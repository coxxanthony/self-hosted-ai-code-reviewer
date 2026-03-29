import express from "express";
import axios from "axios";
import fs from "fs";
import type { PRWebhook, LLMResponse } from "./types.ts";

const app = express();
app.use(express.json());

const GITEA_TOKEN = process.env.GITEA_TOKEN;
const LLM_URL = `${process.env.LLM_BASE_URL}/generate`;
const AI_MODEL = process.env.AI_MODEL || "deepseek-coder";
const GITEA_URL = process.env.GITEA_INTERNAL_URL || "http://localhost:3000";

let config: Record<string, any> = {};
try {
  const configRaw = fs.readFileSync("./src/config.json", "utf-8");
  config = JSON.parse(configRaw);
} catch (err) {
  console.warn("Using default rules (config.json not found)");
}

const http = axios.create({ timeout: 600000 }); // 60s for local LLMs

async function withRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i === retries - 1) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error("Retry failed");
}

function splitByFile(diff: string): Record<string, string> {
  const fileMap: Record<string, string> = {};
  const parts = diff.split(/^diff --git /m);

  parts.forEach((part) => {
    if (!part.trim()) return;
    const lines = part.split("\n");
    const fileName =
      (lines[0]?.split(" ").pop() ?? "").replace("b/", "") || "unknown_file";
    fileMap[fileName] = part;
  });
  return fileMap;
}

app.post("/webhook", async (req, res) => {
  const payload: PRWebhook = req.body;
  if (!payload?.pull_request) return res.sendStatus(400);

  if (["closed", "merged"].includes(payload.pull_request.state))
    return res.sendStatus(200);

  res.sendStatus(200);

  (async () => {
    try {
      const diffUrl = payload.pull_request.diff_url.replace(
        "localhost",
        "gitea",
      );
      const diffResp = await withRetry(() => http.get<string>(diffUrl));

      const fileMap = splitByFile(diffResp.data);
      const reviews: string[] = [];

      for (const [fileName, fileDiff] of Object.entries(fileMap)) {
        console.log(
          `[PR #${payload.pull_request.number}] Starting LLM analysis for ${fileName}... (This may take several minutes)`,
        );

        const llmResp = await withRetry(() =>
          http.post<LLMResponse>(LLM_URL, {
            model: AI_MODEL,
            system: `
              You are a Senior Software Engineer enforcing these Company Standards:
              - No nested loops > 100 iterations.
              - Max function length: ${config.general?.maxFunctionLength || 50} lines.
              - Forbidden patterns: ${config.general?.forbiddenPatterns?.join(", ") || "none"}.
              - Naming: Variables/Functions must be ${config.namingConventions?.variables || "camelCase"}.
              - Style: Be ${config.codeReview?.commentStyle || "concise"}.
            `,
            prompt: `
              [TASK]
              Review the diff for ${fileName} against the standards above.
              
              [CRITICAL]
              - If code follows standards and has no bugs → ONLY respond "NO_ISSUES".
              - Focus on Security (SQLi, Secrets) and Performance.
              
              FORMAT:
              - **Line [Num]**: [Title]
              - **Issue**: [Explanation]
              - **Suggestion**: \`\`\`[lang]\n[Code]\n\`\`\`

              DIFF:
              ${fileDiff}
            `,
            stream: false,
            options: { temperature: 0.1 },
          }),
        );

        const result = llmResp.data.response.trim();
        if (result !== "NO_ISSUES") reviews.push(result);
        console.log(
          `[PR #${payload.pull_request.number}] Finished ${fileName}.`,
        );
      }

      if (reviews.length === 0) return;

      await withRetry(() =>
        http.post(
          `${GITEA_URL}/api/v1/repos/${payload.repository.full_name}/pulls/${payload.pull_request.number}/reviews`,
          {
            body: `${reviews.join("\n\n---\n\n")}`,
            event: "COMMENT",
            commit_id: payload.pull_request.head.sha,
          },
          { headers: { Authorization: `token ${GITEA_TOKEN}` } },
        ),
      );
    } catch (err) {
      console.error(
        "Review failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
});

app.listen(8000, () => console.log("AI Code Reviewer Live on 8000"));
