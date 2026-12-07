import { OpenAI } from "openai";

export const OPENAI_MODEL = "gpt-6-luna";

export function createOpenAIClient() {
  return new OpenAI({ apiKey: process.env.OPEN_API_KEY });
}
