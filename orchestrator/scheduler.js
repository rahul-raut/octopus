import 'dotenv/config';
import cron from 'node-cron';
import { createMissionContext } from '../context/mission-context.js';
import { runSecurityFlow } from './pipeline.js';

/**
 * Scheduled security scan — runs every Sunday at 02:00.
 * This is the "3am scan" from the demo story.
 *
 * In production: deploy this as a long-running process (systemd, PM2, etc.)
 * For demo: node orchestrator/scheduler.js  (or trigger manually)
 */

const SCHEDULE = process.env.SCAN_CRON ?? '0 2 * * 0'; // every Sunday at 02:00

console.log(`Octopus scheduler started. Security scan scheduled: ${SCHEDULE}`);

cron.schedule(SCHEDULE, async () => {
  console.log(`[${new Date().toISOString()}] Starting scheduled security scan...`);

  const ctx = createMissionContext({ flow: 'security', triggeredBy: 'scheduler' });

  try {
    await runSecurityFlow(ctx);
    console.log(`[${new Date().toISOString()}] Scan complete. PR: ${ctx.security.prUrl}`);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Scan failed:`, err.message);
  }
}, {
  timezone: 'UTC',
});

// Also support manual trigger via stdin for demo purposes
process.stdin.resume();
process.stdin.on('data', async (data) => {
  if (data.toString().trim() === 'run') {
    console.log('Manual trigger received...');
    const ctx = createMissionContext({ flow: 'security', triggeredBy: 'manual' });
    await runSecurityFlow(ctx).catch(console.error);
  }
});
