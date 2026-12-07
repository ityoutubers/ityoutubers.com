import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { OpenAI } from "openai";
import { Telegram } from "telegraf";
import { runWeeklyVideoDigest } from "../lib/weeklyVideoDigest.js";

const video = {
  id: "Example0001",
  title: "Параллельность в Go: map & mutex",
  channelId: "go",
  publishedAt: new Date("2026-12-01T10:00:00Z"),
  description: "Разбор sync.Map и обычной map под мьютексом.",
};
const pick = { id: video.id, summary: "Как выбирать между sync.Map и map <K, V> под мьютексом." };

async function setup(t, { videos = [video], picks = [pick], telegramError, finish = "stop" } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: JSON.parse(body) });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/chat/completions") {
      res.end(JSON.stringify({ choices: [{
        finish_reason: finish, message: { content: JSON.stringify({ picks }) },
      }] }));
    } else if (telegramError) {
      res.statusCode = telegramError;
      res.end(JSON.stringify({ ok: false, error_code: telegramError, description: "test failure" }));
    } else {
      res.end(JSON.stringify({ ok: true, result: { message_id: 42 } }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const apiRoot = `http://127.0.0.1:${server.address().port}`;

  const saved = new Map();
  const collections = {
    videos: { find: ({ publishedAt: { $gte, $lt } }) => ({
      toArray: async () => videos.filter(({ publishedAt }) => publishedAt >= $gte && publishedAt < $lt),
    }) },
    channels: { find: () => ({ toArray: async () => [{ id: "go", snippet: { title: "Go & Co" } }] }) },
    weeklyVideoDigests: {
      findOne: async ({ _id }) => saved.get(_id),
      insertOne: async (document) => {
        if (saved.has(document._id)) throw Object.assign(new Error("duplicate key"), { code: 11000 });
        saved.set(document._id, document);
      },
      deleteOne: async ({ _id }) => saved.delete(_id),
      updateOne: async ({ _id }, { $set }) => Object.assign(saved.get(_id), $set),
    },
  };
  return {
    requests,
    saved,
    args: {
      db: { collection: (name) => collections[name] },
      openai: new OpenAI({ apiKey: "fixture", baseURL: `${apiRoot}/v1` }),
      telegram: new Telegram("fixture", { apiRoot }),
      channelId: "@fixture",
      now: new Date("2026-12-07T09:00:00Z"),
    },
  };
}

test("previews last week with Luna, catalog links and escaped text without recording an issue", async (t) => {
  const afterWeek = { ...video, id: "Example0002", publishedAt: new Date("2026-12-07T00:00:00Z") };
  const sameAuthor = { ...video, id: "Example0003" };
  const fakePick = { id: "Example9999", summary: "Вымышленная запись" };
  const { args, requests, saved } = await setup(t, {
    videos: [video, afterWeek, sameAuthor],
    picks: [pick, { ...pick, id: sameAuthor.id }, fakePick],
  });
  const result = await runWeeklyVideoDigest({ ...args, telegram: undefined });

  assert.equal(result.status, "preview");
  assert.match(result.html, /30 ноября\s*–\s*6 декабря/);
  assert.match(result.html, /watch\?v=Example0001/);
  assert.match(result.html, /Go &amp; Co/);
  assert.match(result.html, /map &lt;K, V&gt;/);
  assert.doesNotMatch(result.html, /Example000[23]|Example9999/);
  assert.equal(saved.size, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, "gpt-6-luna");
  assert.deepEqual(JSON.parse(requests[0].body.messages[1].content).map(({ id }) => id), [video.id, sameAuthor.id]);
});

test("skips OpenAI and Telegram when the week has no videos", async (t) => {
  const { args, requests, saved } = await setup(t, { videos: [] });
  assert.equal((await runWeeklyVideoDigest(args)).status, "empty");
  assert.equal(requests.length, 0);
  assert.equal(saved.size, 0);
});

test("concurrent runs send a single Telegram message and retries find its ID", async (t) => {
  const { args, requests } = await setup(t);
  await Promise.all([runWeeklyVideoDigest(args), runWeeklyVideoDigest(args)]);
  assert.deepEqual(await runWeeklyVideoDigest(args), { status: "sent", messageId: 42 });
  const deliveries = requests.filter(({ path }) => path.endsWith("/sendMessage"));
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].body.chat_id, "@fixture");
  assert.equal(deliveries[0].body.parse_mode, "HTML");
  assert.deepEqual(deliveries[0].body.link_preview_options, { is_disabled: true });
});

test("a rejected Telegram request frees the week for retry", async (t) => {
  const { args, saved } = await setup(t, { telegramError: 403 });
  await assert.rejects(runWeeklyVideoDigest(args), /403: test failure/);
  assert.equal(saved.size, 0);
});

test("unconfirmed Telegram delivery blocks an automatic duplicate", async (t) => {
  const { args, requests, saved } = await setup(t, { telegramError: 502 });
  await assert.rejects(runWeeklyVideoDigest(args), (error) => error.response?.error_code === 502);
  await assert.rejects(runWeeklyVideoDigest(args), /delivery is unconfirmed/);
  assert.equal(saved.size, 1);
  assert.equal(requests.filter(({ path }) => path.endsWith("/sendMessage")).length, 1);
});

test("an incomplete OpenAI response leaves the week unpublished", async (t) => {
  const { args, requests, saved } = await setup(t, { finish: "length" });
  await assert.rejects(runWeeklyVideoDigest(args), /complete video selection/);
  assert.equal(saved.size, 0);
  assert.equal(requests.length, 1);
});
