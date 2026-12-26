import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  cosineSimilarity,
  embedTexts,
  getSimilarityThreshold,
  splitDocumentIntoPassages,
  type EmbedEnv,
} from "../src/embeddings.ts";
import { COMPANY_POLICIES } from "../src/policies.ts";

export type EvalExpectation =
  | "abstain"
  | {
      documentId: string;
      line: number;
    };

export type RetrievalEvalCase = {
  id: string;
  companyKey: "company-a" | "company-b";
  question: string;
  expect: EvalExpectation;
};

export type EvalResult = {
  id: string;
  companyKey: string;
  question: string;
  expected: string;
  topSimilarity: number;
  abstained: boolean;
  foundInTop3: boolean;
  passed: boolean;
  topHits: Array<{ documentId: string; line: number; similarity: number }>;
};

export type RetrievalEvalSummary = {
  threshold: number;
  mode: string;
  totalCases: number;
  answerableTotal: number;
  answerableFoundInTop3: number;
  abstainTotal: number;
  abstainCorrect: number;
  results: EvalResult[];
};

export async function runRetrievalEvaluation(
  cases: RetrievalEvalCase[],
  embedEnv: EmbedEnv & { POLICY_SIMILARITY_THRESHOLD?: string },
): Promise<RetrievalEvalSummary> {
  const hasWorkersAiCredentials = Boolean(
    embedEnv.WORKERS_AI_ACCOUNT_ID?.trim() &&
      embedEnv.WORKERS_AI_API_TOKEN?.trim(),
  );
  const mode =
    embedEnv.EMBEDDER_MODE?.trim().toLowerCase() === "deterministic"
      ? "deterministic"
      : hasWorkersAiCredentials
        ? "workers-ai"
        : "deterministic";

  const effectiveEnv: EmbedEnv & { POLICY_SIMILARITY_THRESHOLD?: string } =
    mode === "deterministic"
      ? { ...embedEnv, EMBEDDER_MODE: "deterministic" }
      : embedEnv;
  const threshold = getSimilarityThreshold(effectiveEnv);

  // Build per-company passage index in memory (same splitting + embed() path as production).
  const companyIndexes = new Map<
    string,
    Array<{ documentId: string; line: number; content: string; embedding: number[] }>
  >();

  for (const company of COMPANY_POLICIES) {
    const entries: Array<{ documentId: string; line: number; content: string }> = [];
    for (const doc of company.documents) {
      for (const passage of splitDocumentIntoPassages(doc.content)) {
        entries.push({
          documentId: doc.documentId,
          line: passage.line,
          content: passage.content,
        });
      }
    }
    const vectors = await embedTexts(
      entries.map((e) => e.content),
      effectiveEnv,
    );
    companyIndexes.set(
      company.companyKey,
      entries.map((e, idx) => ({ ...e, embedding: vectors[idx] })),
    );
  }

  const questionVectors = await embedTexts(
    cases.map((c) => c.question),
    effectiveEnv,
  );

  const results: EvalResult[] = [];
  let answerableTotal = 0;
  let answerableFoundInTop3 = 0;
  let abstainTotal = 0;
  let abstainCorrect = 0;

  for (let i = 0; i < cases.length; i += 1) {
    const evalCase = cases[i];
    const index = companyIndexes.get(evalCase.companyKey) ?? [];
    const qVec = questionVectors[i];

    const ranked = index
      .map((entry) => ({
        documentId: entry.documentId,
        line: entry.line,
        similarity: Number(cosineSimilarity(qVec, entry.embedding).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);

    const topSimilarity = ranked[0]?.similarity ?? 0;
    const abstained = ranked.length === 0 || topSimilarity < threshold;

    if (evalCase.expect === "abstain") {
      abstainTotal += 1;
      const passed = abstained;
      if (passed) {
        abstainCorrect += 1;
      }
      results.push({
        id: evalCase.id,
        companyKey: evalCase.companyKey,
        question: evalCase.question,
        expected: "abstain",
        topSimilarity,
        abstained,
        foundInTop3: false,
        passed,
        topHits: ranked,
      });
    } else {
      answerableTotal += 1;
      const foundInTop3 =
        !abstained &&
        ranked.some(
          (hit) =>
            hit.documentId === (evalCase.expect as { documentId: string; line: number }).documentId &&
            hit.line === (evalCase.expect as { documentId: string; line: number }).line &&
            hit.similarity >= threshold,
        );
      if (foundInTop3) {
        answerableFoundInTop3 += 1;
      }
      results.push({
        id: evalCase.id,
        companyKey: evalCase.companyKey,
        question: evalCase.question,
        expected: `${evalCase.expect.documentId}:${evalCase.expect.line}`,
        topSimilarity,
        abstained,
        foundInTop3,
        passed: foundInTop3,
        topHits: ranked,
      });
    }
  }

  return {
    threshold,
    mode,
    totalCases: cases.length,
    answerableTotal,
    answerableFoundInTop3,
    abstainTotal,
    abstainCorrect,
    results,
  };
}

function readDevVars(baseDir: string): Record<string, string> {
  const devVarsPath = path.join(baseDir, ".dev.vars");
  const result: Record<string, string> = {};
  if (!fs.existsSync(devVarsPath)) {
    return result;
  }
  const content = fs.readFileSync(devVarsPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

async function runCli(): Promise<void> {
  const baseDir = path.resolve(import.meta.dirname, "..");
  const devVars = readDevVars(baseDir);
  const evalPath = path.resolve(import.meta.dirname, "retrieval.json");
  const cases = JSON.parse(fs.readFileSync(evalPath, "utf8")) as RetrievalEvalCase[];

  const summary = await runRetrievalEvaluation(cases, {
    EMBEDDER_MODE: process.env.EMBEDDER_MODE ?? devVars.EMBEDDER_MODE,
    WORKERS_AI_ACCOUNT_ID:
      process.env.WORKERS_AI_ACCOUNT_ID ?? devVars.WORKERS_AI_ACCOUNT_ID,
    WORKERS_AI_API_TOKEN:
      process.env.WORKERS_AI_API_TOKEN ?? devVars.WORKERS_AI_API_TOKEN,
    POLICY_SIMILARITY_THRESHOLD:
      process.env.POLICY_SIMILARITY_THRESHOLD ?? devVars.POLICY_SIMILARITY_THRESHOLD,
  });

  console.log(
    `Retrieval eval (${summary.mode}, threshold=${summary.threshold}): ` +
      `found-in-top-3 ${summary.answerableFoundInTop3}/${summary.answerableTotal}, ` +
      `abstentions ${summary.abstainCorrect}/${summary.abstainTotal}`,
  );
  for (const r of summary.results) {
    const status = r.passed ? "PASS" : "FAIL";
    const got = r.abstained
      ? `abstain (top=${r.topSimilarity})`
      : r.topHits.map((h) => `${h.documentId}:${h.line}(${h.similarity})`).join(", ");
    console.log(`  [${status}] ${r.id} (${r.companyKey}) expect=${r.expected} got=${got}`);
  }

  if (
    summary.answerableFoundInTop3 < summary.answerableTotal ||
    summary.abstainCorrect < summary.abstainTotal
  ) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
