import express from "express";
import axios from "axios";
import fs from "fs";
import type { PRWebhook, LLMResponse } from "./types.ts";

const app = express();
app.use(express.json());

const GITEA_TOKEN = process.env.GITEA_TOKEN;
const LLM_URL = `${process.env.LLM_BASE_URL}/generate`;
const USE_OPENROUTER = process.env.OPENROUTER_MODE === "true";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_URL =
  process.env.OPENROUTER_URL || "https://openrouter.ai/api/v1/chat/completions";
const CHUNK_SIZE = 50;

async function callLLM(prompt: string) {
  if (USE_OPENROUTER) {
    // OpenRouter call
    const resp = await axios.post(
      OPENROUTER_URL,
      {
        model: process.env.OPENROUTER_MODEL || "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        stream: false,
      },
      {
        headers: {
          Authorization: `Bearer ${OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
        },
      },
    );
    return resp.data.choices?.[0]?.message?.content ?? "";
  } else {
    // Existing local LLM call
    const resp = await axios.post<LLMResponse>(LLM_URL, {
      model: process.env.AI_MODEL,
      prompt,
      stream: false,
      options: {
        max_tokens: process.env.MAX_TOKENS
          ? parseInt(process.env.MAX_TOKENS)
          : 0,
        temperature: process.env.TEMPERATURE
          ? parseFloat(process.env.TEMPERATURE)
          : 1.0,
        seed: process.env.SEED ? parseInt(process.env.SEED) : 0,
        top_p: process.env.TOP_P ? parseFloat(process.env.TOP_P) : 0.0,
      },
    });
    return resp.data.response;
  }
}

let config: Record<string, any> = {};
try {
  const configRaw = fs.readFileSync("./src/config.json", "utf-8");
  config = JSON.parse(configRaw);
  console.log("Config loaded successfully");
} catch (err) {
  console.warn("Could not load config.json, using empty config", err);
}

// Helper: split diff into chunks
function splitDiff(diff: string): string[] {
  const lines = diff.split("\n");
  const chunks: string[] = [];

  for (let i = 0; i < lines.length; i += CHUNK_SIZE) {
    const numberedLines = lines.slice(i, i + CHUNK_SIZE).map((line, index) => {
      return `Line ${i + index + 1}: ${line}`;
    });

    chunks.push(numberedLines.join("\n"));
  }
  return chunks;
}

// Webhook endpoint
app.post("/webhook", async (req, res) => {
  const payload: PRWebhook = req.body;

  if (
    payload.pull_request.state === "closed" ||
    payload.pull_request.state === "merged" ||
    payload.pull_request.state === "deleted"
  ) {
    console.log(
      `PR #${payload.pull_request.number} is closed or merged. Skipping review.`,
    );
    return res.status(200).send("PR is closed or merged, no action taken.");
  }

  const allowedActions = ["opened", "reopened", "synchronized"];
  if (payload.action && !allowedActions.includes(payload.action)) {
    console.log(`Action "${payload.action}" ignored.`);
    return res.status(200).send("Action ignored.");
  }

  res.sendStatus(200);

  (async () => {
    try {
      console.log(
        `Processing PR #${payload.pull_request.number} in background.`,
      );

      const diffUrl = payload.pull_request.diff_url.replace(
        "localhost",
        "gitea",
      );
      const diffResp = await axios.get<string>(diffUrl);
      const diffChunks = splitDiff(diffResp.data);
      const reviews: string[] = [];

      for (const chunk of diffChunks) {
        const llmRespText = await callLLM(`
          Act as a Senior Software Engineer providing a CodeRabbit-style review.
          Review the following Git Diff and provide a concise, technical analysis.

          CRITICAL RULES:
          1. Only report genuine ISSUES (bugs, security risks, or major clean-code violations).
          2. If the code is correct and follows best practices, respond ONLY with "NO_ISSUES".
          3. Do not provide polite introductions or "Overall, this looks good" summaries.
          4. Focus on lines marked with [+] or [-].

          FORMAT FOR EACH FINDING:
          - **Line [Line Number]**: [Short descriptive title]
          - **Issue**: [Technical explanation of the problem]
          - **Suggestion**: 
          \`\`\`[language]
          [Provide the corrected code block here]
          \`\`\`

          DIFF TO ANALYZE:
          ${chunk}
        `);
        reviews.push(llmRespText);
      }

      const aiContent = reviews.join("\n\n---\n\n").trim();

      if (!aiContent) {
        console.log("LLM produced no review content. Skipping Gitea post.");
        return;
      }

      await axios.post(
        `http://gitea:3000/api/v1/repos/${payload.repository.full_name}/pulls/${payload.pull_request.number}/reviews`,
        {
          body: aiContent,
          event: "COMMENT",
          commit_id: payload.pull_request.head.sha,
        },
        {
          headers: {
            Authorization: `token ${GITEA_TOKEN}`, // Gitea uses 'token' prefix
            "Content-Type": "application/json",
          },
        },
      );

      console.log("AI Review posted successfully.");
    } catch (err) {
      console.error("Background processing error:", err);
    }
  })();
});

app.get("/", (_req, res) => {
  res.status(200).send("AI Code Reviewer Backend is running!");
});

app.listen(8000, () =>
  console.log("AI Code Reviewer Backend is running on port 8000"),
);
