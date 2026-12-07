import { Telegram } from "telegraf";
import { MongoClient } from "mongodb";
import { youtube } from "@googleapis/youtube";
import { Client } from "@notionhq/client";
import Parser from "rss-parser";
import _ from "lodash";
// import { OpenAI } from "openai";
// import pThrottle from "p-throttle";
import * as dotenv from "dotenv";

dotenv.config({ path: "./.env.local" });

// const openai = new OpenAI({ apiKey: process.env.OPEN_API_KEY });
// function generatePrompt(description) {
//   return `Отвечай в формате {ad: string, confidence: int}. Выдели в тексте рекламное сообщение если оно есть и оцени уверенность в том, что это реклама от 0-100. Что не является рекламой: просьба подписаться или поддержать автора. Текст:
//   ${description}`;
// }
// const throttle = pThrottle({
//   limit: 1,
//   interval: 1500,
// });
// const throttledOpenAi = throttle(async (messages) =>
//   openai.chat.completions
//     .create({
//       model: "gpt-4o",
//       messages,
//     })
//     .catch(console.error)
// );

const notion = new Client({
  auth: process.env.NOTION_API_KEY,
});
const youtubeApi = youtube({
  version: "v3",
  auth: process.env.GOOGLE_API_KEY,
});
const parser = new Parser({
  customFields: { item: ["yt:videoId", "yt:channelId", "media:group"] },
});

async function getTopicsQuery(
  start_cursor,
  database_id = process.env.NOTION_TOPICS_DB_UID
) {
  return notion.databases.query({ database_id, start_cursor });
}

async function getPaginatedData(queryFunc) {
  let items = [];

  let page = await queryFunc();
  items = page.results;

  while (page.has_more) {
    page = await queryFunc(page.next_cursor);
    items = items.concat(page.results);
  }

  return items;
}

async function getChannels() {
  async function query(start_cursor, database_id = process.env.NOTION_DB_UID) {
    return notion.databases.query({
      database_id,
      start_cursor,
    });
  }

  return getPaginatedData(query);
}

export async function getTopics() {
  const topics = (await getPaginatedData(getTopicsQuery)).map((topic) => ({
    id: topic.id,
    name: topic.properties.Name.title[0]?.plain_text,
  }));

  return topics;
}

const idsLens = (item) =>
  item.properties["Channel ID"].rich_text[0]?.plain_text;
const topisLens = (item) =>
  item.properties["Topic"].relation.map(({ id }) => id);
const courseLens = (item) =>
  item.properties["CourseURL"]
    ? {
        url: item.properties["CourseURL"]?.url,
        title: item.properties["CourseTitle"].rich_text[0]?.plain_text,
        description:
          item.properties["CourseDescription"].rich_text[0]?.plain_text,
      }
    : {};
const duration = (d) => {
  // d = PT1H35M39S
  const hours = d.match(/(\d+)H/)?.[1] || 0;
  const minutes = d.match(/(\d+)M/)?.[1] || 0;
  const seconds = d.match(/(\d+)S/)?.[1] || 0;
  return `${hours < 10 ? `0${hours}` : hours}:${
    minutes < 10 ? `0${minutes}` : minutes
  }:${seconds < 10 ? `0${seconds}` : seconds}`;
};

const youtubeAccessErrors = new Set([
  "quotaExceeded",
  "dailyLimitExceeded",
  "QUOTA_EXCEEDED",
  "API_KEY_INVALID",
  "API_KEY_SERVICE_BLOCKED",
  "API_KEY_IP_ADDRESS_BLOCKED",
  "API_KEY_HTTP_REFERRER_BLOCKED",
  "SERVICE_DISABLED",
]);

function useRssWhenApiUnavailable(error) {
  const details = error.response?.data?.error;
  const reason = [...(details?.details || []), ...(details?.errors || [])]
    .find(({ reason }) => youtubeAccessErrors.has(reason))?.reason;
  if (!reason) throw error;

  console.warn(`YouTube Data API unavailable (${reason}). Continuing with RSS data.`);
  return null;
}

export async function getYouTubeChannels({ notify = true } = {}) {
  const ytChannels = await getChannels();
  const ytChannelsIds = ytChannels.map(idsLens).filter((id) => !!id);

  const meta = ytChannels.reduce(function (acc, cur) {
    acc[idsLens(cur)] = {
      isMember: cur.properties["Active"].checkbox,
      topics: topisLens(cur),
      course: courseLens(cur),
    };
    return acc;
  }, {});

  const maxResults = 50;
  const hasApiKey = Boolean(process.env.GOOGLE_API_KEY);
  if (!hasApiKey) console.warn("GOOGLE_API_KEY missing. Continuing with RSS data.");
  const channels = hasApiKey
    ? await Promise.all(
        _.chunk(ytChannelsIds, maxResults).map((chunk) =>
          youtubeApi.channels.list({
            id: chunk.join(","),
            part: "id,snippet,statistics,contentDetails",
            maxResults,
          })
        )
      ).catch(useRssWhenApiUnavailable)
    : null;
  let youtubeChannels = channels?.flatMap(({ data }) => data.items) || [];

  const channelRSSURL = (id) =>
    `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;

  const videos = {};
  for (const channelId of ytChannelsIds) {
    const feed = await parser
      .parseURL(channelRSSURL(channelId))
      .catch((error) => {
        console.error(`YouTube RSS for ${channelId}: ${error.message}`);
      });
    const video = feed?.items?.[0];
    const id = video?.["yt:videoId"];
    const publishedAt = new Date(video?.pubDate);
    if (!id || !Number.isFinite(publishedAt.getTime())) continue;

    const media = video["media:group"];
    const community = media?.["media:community"]?.[0];
    videos[channelId] = {
      id,
      channelId,
      isMember: meta[channelId].isMember,
      publishedAt,
      title: video.title,
      thumbnail: media?.["media:thumbnail"]?.[0]?.$ || {
        url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      },
      views: parseInt(community?.["media:statistics"]?.[0]?.$?.views, 10) || 0,
      likes: parseInt(community?.["media:starRating"]?.[0]?.$?.count, 10) || 0,
      description: media?.["media:description"]?.join("\n"),
    };
  }

  youtubeChannels.forEach((ytChannel) => {
    delete ytChannel["etag"];
    delete ytChannel["kind"];
    delete ytChannel["contentDetails"];
    delete ytChannel["snippet"]["localized"];
    delete ytChannel["snippet"]["publishedAt"];
    delete ytChannel["snippet"]["thumbnails"]["default"];
    delete ytChannel["snippet"]["thumbnails"]["high"];
  });

  const mongo = new MongoClient(process.env.MONGODB_URI);
  const videosList = Object.values(videos);
  let newVideos = [];
  try {
    await mongo.connect();
    const db = mongo.db("ityoutubers");
    const channelCollection = db.collection("channels");

    if (channels === null) {
      youtubeChannels = await channelCollection
        .find({ id: { $in: ytChannelsIds } })
        .project({ _id: 0, id: 1 })
        .toArray();
    }

    if (videosList.length) {
      const collection = db.collection("videos");
      let metadata = {};
      if (channels !== null) {
        const videoIds = videosList.map(({ id }) => id);
        const enriched = await collection
          .find({ id: { $in: videoIds }, "meta.id": { $exists: true } })
          .project({ _id: 0, id: 1 })
          .toArray();
        const enrichedIds = new Set(enriched.map(({ id }) => id));
        const missingIds = videoIds.filter((id) => !enrichedIds.has(id));
        const responses = await Promise.all(
          _.chunk(missingIds, maxResults).map((ids) =>
            youtubeApi.videos.list({
              id: ids.join(","),
              part:
                "id,snippet,statistics,contentDetails,liveStreamingDetails,localizations,player," +
                "recordingDetails,status,topicDetails",
            })
          )
        ).catch(useRssWhenApiUnavailable);
        metadata = _.keyBy(
          responses?.flatMap(({ data }) => data.items || []),
          "id"
        );
      }
      const records = videosList.map((video) => ({
        ...video,
        ...(metadata[video.id] && { meta: metadata[video.id] }),
      }));
      const result = await collection.bulkWrite(
        records.map((video) => ({
          updateOne: {
            filter: { id: video.id },
            update: { $set: video },
            upsert: true,
          },
        })),
        { ordered: false }
      );
      newVideos = Object.keys(result.upsertedIds).map((index) => records[index]);
    }

    for (const channel of youtubeChannels) {
      Object.assign(channel, meta[channel.id]);
      if (videos[channel.id]) channel.lastVideo = videos[channel.id];
    }

    if (youtubeChannels.length) {
      await channelCollection.bulkWrite(
        youtubeChannels.map((channel) => ({
          updateOne: {
            filter: { id: channel.id },
            update: { $set: channel },
            upsert: channels !== null,
          },
        })),
        { ordered: false }
      );
    }
  } finally {
    await mongo.close();
  }

  const notifications = newVideos.filter(
    (video) => video.isMember && video.meta
  );
  if (notify && notifications.length) await sendVideoNotifications(notifications);

  console.log(
    `Updated ${youtubeChannels.length} channels and ${videosList.length} videos (${newVideos.length} new)`
  );

  return youtubeChannels.sort((a, b) => (a.id > b.id ? 1 : -1));
}

async function sendVideoNotifications(videos) {
  const bot = new Telegram(process.env.TELEGRAM_BOT_TOKEN);

  const videosByChannel = _(videos).groupBy("channelId").value();

  await Promise.allSettled(
    Object.entries(videosByChannel).map(([channelId, videos]) => {
      console.log("Sending video notifications for ", channelId);
      if (videos.length > 1) {
        // if there are more than one video, send them as an album
        const caption =
          videos
            .map(
              (video, i) =>
                `${i + 1}. <a href="https://youtu.be/${video.id}">${
                  video.title
                }</a> (${duration(video.meta.contentDetails?.duration)})`
            )
            .join("\n") +
          `\n\nАвтор: <a href="https://youtube.com/channel/${channelId}">${videos[0].meta?.snippet.channelTitle}</a>`;

        return bot
          .sendMediaGroup(
            process.env.VIDEO_CHANNEL_ID,
            videos.map((video, i) => ({
              type: "photo",
              media: video.meta?.snippet.thumbnails.maxres.url,
              caption: i === 0 ? caption : undefined, // caption for the first photo will be the caption of the whole album
              parse_mode: i === 0 ? "HTML" : undefined, // otherwise it will not be show
            }))
          )
          .catch(console.error);
      } else {
        const video = videos[0];
        return bot
          .sendPhoto(
            process.env.VIDEO_CHANNEL_ID,
            video.meta?.snippet.thumbnails.maxres.url,
            {
              caption:
                `<a href="https://youtu.be/${video.id}">${
                  video.title
                }</a> (${duration(video.meta.contentDetails?.duration)})\n\n` +
                `Автор: <a href="https://youtube.com/channel/${channelId}">${video.meta?.snippet.channelTitle}</a>\n\n` +
                `${video.meta.snippet.description.substring(0, 150)}...`,
              parse_mode: "HTML",
            }
          )
          .catch(console.error);
      }
    })
  );
}
