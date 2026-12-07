import { getYouTubeChannels } from "./lib/data.js";

try {
  await getYouTubeChannels({
    notify: !process.argv.includes("--skip-notifications"),
  });
} catch (error) {
  const reason = error.response?.data?.error?.details?.find(
    (detail) => detail.reason
  )?.reason;
  const key = process.env.GOOGLE_API_KEY;
  const message = key ? error.message.replaceAll(key, "[redacted]") : error.message;
  console.error("Video update failed", reason || "", message);
  process.exitCode = 1;
}
