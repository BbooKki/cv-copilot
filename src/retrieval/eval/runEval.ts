import {entryPassage} from '../../bank/schema';
import {retrieve, semanticRank, type Vector} from '../hybrid';
import {splitJobIntoChunks} from '../text';
import type {EmbeddingKind, EmbeddingToMainMessage, MainToEmbeddingMessage} from '../embedding.protocol';
import {evalBank, evalJobs} from './fixtures';
import {mean, recallAtK, reciprocalRank} from './metrics';

/**
 * Retrieval evaluation with the real on-device model. Open
 * /src/retrieval/eval/run.html in `npm run dev`; the first run downloads the
 * model. Results render as a table and are exposed on `window.__RETRIEVAL_EVAL__`.
 */
type Row = {job: string; language: string; method: string; recall5: number; rr: number; top: string[]};

const worker = new Worker(new URL('../embedding.worker.ts', import.meta.url), {type: 'module'});
let nextId = 1;

function embed(kind: EmbeddingKind, texts: string[]): Promise<number[][]> {
  const requestId = nextId++;
  return new Promise((resolve, reject) => {
    const listener = (event: MessageEvent<EmbeddingToMainMessage>) => {
      const message = event.data;
      if (message.type === 'embeddings' && message.requestId === requestId) { worker.removeEventListener('message', listener); resolve(message.vectors); }
      if (message.type === 'error' && message.requestId === requestId) { worker.removeEventListener('message', listener); reject(new Error(message.message)); }
    };
    worker.addEventListener('message', listener);
    worker.postMessage({type: 'embed', requestId, kind, texts} satisfies MainToEmbeddingMessage);
  });
}

async function run(): Promise<void> {
  const status = document.getElementById('status')!;
  status.textContent = 'Loading model and embedding the bank…';
  const passageVectors = await embed('passage', evalBank.map(entryPassage));
  const entryVectors = new Map<string, Vector>(evalBank.map((entry, index) => [entry.id, passageVectors[index]!]));
  const rows: Row[] = [];
  const jobVectors = new Map<string, Vector[]>();
  for (const job of evalJobs) {
    const jobChunkVectors = await embed('query', splitJobIntoChunks(job.text));
    jobVectors.set(job.id, jobChunkVectors);
    const rankings: Record<string, string[]> = {
      keyword: retrieve(evalBank, job.text, {topK: 5}).map(result => result.entry.id),
      semantic: semanticRank(entryVectors, jobChunkVectors).slice(0, 5).map(item => item.id),
      hybrid: retrieve(evalBank, job.text, {topK: 5, semantic: {entryVectors, jobChunkVectors}}).map(result => result.entry.id),
    };
    for (const [method, ranked] of Object.entries(rankings)) {
      rows.push({job: job.id, language: job.language, method, recall5: recallAtK(ranked, job.relevant, 5), rr: reciprocalRank(ranked, job.relevant), top: ranked});
    }
  }
  const summary = ['keyword', 'semantic', 'hybrid'].flatMap(method => ['all', 'en', 'ko'].map(language => {
    const subset = rows.filter(row => row.method === method && (language === 'all' || row.language === language));
    return {method, language, recall5: mean(subset.map(row => row.recall5)), mrr: mean(subset.map(row => row.rr))};
  }));
  // Minimum-similarity sweep: how many irrelevant entries each cut-off lets through, and what it costs in recall.
  const thresholds = [0, 0.7, 0.72, 0.74, 0.76, 0.78, 0.8, 0.82, 0.84];
  const sweep = thresholds.map(minSimilarity => {
    const perJob = evalJobs.map(job => {
      const ranked = retrieve(evalBank, job.text, {topK: 5, semantic: {entryVectors, jobChunkVectors: jobVectors.get(job.id)!, minSimilarity}}).map(result => result.entry.id);
      return {language: job.language, recall5: recallAtK(ranked, job.relevant, 5), irrelevant: ranked.filter(id => !job.relevant.includes(id)).length, empty: ranked.length === 0};
    });
    const pick = (language: string) => perJob.filter(row => language === 'all' || row.language === language);
    return {
      minSimilarity,
      recallAll: mean(pick('all').map(row => row.recall5)),
      recallKo: mean(pick('ko').map(row => row.recall5)),
      irrelevantPerJob: mean(perJob.map(row => row.irrelevant)),
      emptyJobs: perJob.filter(row => row.empty).length,
    };
  });
  // Relative cut-off: keep semantic-only matches within `margin` of the best similarity for this posting.
  const margins = [1, 0.08, 0.06, 0.05, 0.04, 0.03, 0.02];
  const relative = margins.map(margin => {
    const perJob = evalJobs.map(job => {
      const results = retrieve(evalBank, job.text, {topK: 5, semantic: {entryVectors, jobChunkVectors: jobVectors.get(job.id)!}});
      const best = Math.max(...results.map(result => result.semanticSimilarity ?? 0));
      const kept = results.filter(result => result.lexicalRank !== undefined || (result.semanticSimilarity ?? 0) >= best - margin).map(result => result.entry.id);
      return {language: job.language, recall5: recallAtK(kept, job.relevant, 5), irrelevant: kept.filter(id => !job.relevant.includes(id)).length, kept: kept.length};
    });
    const pick = (language: string) => perJob.filter(row => language === 'all' || row.language === language);
    return {margin, recallAll: mean(pick('all').map(row => row.recall5)), recallKo: mean(pick('ko').map(row => row.recall5)), irrelevantPerJob: mean(perJob.map(row => row.irrelevant)), keptPerJob: mean(perJob.map(row => row.kept))};
  });
  // The shipped behaviour: weak matches are labeled, not hidden. A relevant entry labeled weak is a failure.
  const weakLabels = evalJobs.reduce((totals, job) => {
    const results = retrieve(evalBank, job.text, {topK: 5, semantic: {entryVectors, jobChunkVectors: jobVectors.get(job.id)!}});
    for (const result of results.filter(item => item.weak)) totals[job.relevant.includes(result.entry.id) ? 'relevant' : 'irrelevant'] += 1;
    return totals;
  }, {relevant: 0, irrelevant: 0});
  (window as unknown as {__RETRIEVAL_EVAL__: unknown}).__RETRIEVAL_EVAL__ = {summary, rows, sweep, relative, weakLabels};
  status.textContent = 'Done.';
  const table = document.getElementById('summary')!;
  table.innerHTML = `<tr><th>Method</th><th>Jobs</th><th>Recall@5</th><th>MRR</th></tr>${summary.map(item => `<tr><td>${item.method}</td><td>${item.language}</td><td>${item.recall5.toFixed(2)}</td><td>${item.mrr.toFixed(2)}</td></tr>`).join('')}`;
}

run().catch(cause => {
  document.getElementById('status')!.textContent = `Failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  (window as unknown as {__RETRIEVAL_EVAL__: unknown}).__RETRIEVAL_EVAL__ = {error: String(cause)};
});
