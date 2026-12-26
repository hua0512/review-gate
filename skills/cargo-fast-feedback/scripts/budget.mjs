import os from "node:os";

export function parseConcurrency(args) {
  if (args.length === 0) return 1;
  const [flag, value] = args;
  if (
    args.length === 2 &&
    flag === "--concurrency" &&
    /^[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value))
  ) {
    return Number(value);
  }
  throw new Error("Expected --concurrency N with a positive integer number of Rust runs.");
}

export function verificationBudget(concurrency, testCeiling = Infinity) {
  const cpuCount = os.availableParallelism();
  const memoryGiB =
    Math.min(os.totalmem(), process.constrainedMemory() || Infinity, process.availableMemory()) /
    2 ** 30;

  // Estimate 2 GiB per build job with 1 GiB spare for linking and other processes.
  const cpuJobs = Math.floor(cpuCount * 0.75);
  const memoryJobs = Math.floor((memoryGiB - 1) / 2);
  const buildJobs = Math.max(1, Math.min(cpuJobs, memoryJobs));
  let testThreads = Math.min(buildJobs, testCeiling);
  if (memoryGiB <= 10 || cpuCount <= 4) testThreads = Math.min(testThreads, 2);
  else if (memoryGiB <= 18 || cpuCount <= 6) testThreads = Math.min(testThreads, 4);

  // Every concurrent run must fit at least one slot in each phase.
  const batchSize = Math.min(concurrency, testThreads);
  return {
    cpuCount,
    availableMemoryGiB: Number(memoryGiB.toFixed(2)),
    concurrency,
    batchSize,
    cargoBuildJobs: Math.floor(buildJobs / batchSize),
    testThreads: Math.floor(testThreads / batchSize),
  };
}
