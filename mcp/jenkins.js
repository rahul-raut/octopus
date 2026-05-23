import axios from 'axios';

function getClient() {
  const { JENKINS_URL, JENKINS_USER, JENKINS_API_TOKEN } = process.env;
  return axios.create({
    baseURL: JENKINS_URL,
    auth: { username: JENKINS_USER, password: JENKINS_API_TOKEN },
  });
}

/**
 * Trigger a Jenkins job build.
 * Returns the queue item URL (use pollBuild to wait for it).
 */
export async function triggerBuild(jobName, parameters = {}) {
  jobName = jobName ?? process.env.JENKINS_JOB_NAME;
  const client = getClient();

  const hasParams = Object.keys(parameters).length > 0;
  const endpoint = hasParams
    ? `/job/${jobName}/buildWithParameters`
    : `/job/${jobName}/build`;

  const response = await client.post(endpoint, null, {
    params: hasParams ? parameters : undefined,
  });

  const queueUrl = response.headers.location;
  return { queueUrl };
}

/**
 * Poll the queue item until a build number is assigned, then poll the build until done.
 * Returns build result object.
 */
export async function pollBuild(queueUrl, { timeoutMs = 5 * 60 * 1000, intervalMs = 5000 } = {}) {
  const client = getClient();
  const deadline = Date.now() + timeoutMs;

  // Wait for queue item → build number
  let buildUrl = null;
  while (Date.now() < deadline) {
    const { data } = await client.get(`${queueUrl}api/json`);
    if (data.executable?.url) {
      buildUrl = data.executable.url;
      break;
    }
    await sleep(intervalMs);
  }

  if (!buildUrl) throw new Error('Build did not start within timeout');

  // Wait for build to complete
  while (Date.now() < deadline) {
    const { data } = await client.get(`${buildUrl}api/json`);
    if (!data.building) {
      return {
        status: data.result,          // 'SUCCESS' | 'FAILURE' | 'ABORTED'
        url: buildUrl,
        duration: data.duration,
        timestamp: data.timestamp,
        consoleUrl: `${buildUrl}console`,
      };
    }
    await sleep(intervalMs);
  }

  throw new Error('Build did not complete within timeout');
}

/**
 * Fetch the console output of a completed build.
 */
export async function getConsoleOutput(buildUrl) {
  const client = getClient();
  const { data } = await client.get(`${buildUrl}consoleText`);
  return data;
}

/**
 * Parse test results from a build (assumes JUnit publisher configured).
 */
export async function getTestResults(buildUrl) {
  const client = getClient();
  try {
    const { data } = await client.get(`${buildUrl}testReport/api/json`);
    return {
      total: data.totalCount,
      passed: data.passCount,
      failed: data.failCount,
      skipped: data.skipCount,
      suites: data.suites ?? [],
    };
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
