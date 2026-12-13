import { createApp } from './src/app.js';
import { PORT, ALLOW_TEST_CLOCK } from './src/config.js';

const app = createApp();
const port = await app.listen(PORT);

const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`;
const l = app.links(base.replace(/\/$/, ''));
console.log('');
console.log('=== Panic Productions: event line queue is running ===');
console.log(`Guest sign-up link (this is what the QR code points to): ${l.guest}`);
console.log(`PARTY HOST link (PIN required, keep private):             ${l.host}`);
console.log(`READER iPad link (PIN required, keep private):            ${l.reader}`);
console.log(`TV display link (no PIN, keep private):                   ${l.tv}`);
console.log(ALLOW_TEST_CLOCK ? 'TEST CLOCK IS ALLOWED. Turn ALLOW_TEST_CLOCK off before the real party.' : 'Test clock is off. Real time only.');
console.log('');

async function shutdown(sig) {
  console.log(`${sig} received: closing cleanly`);
  await app.stop();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
