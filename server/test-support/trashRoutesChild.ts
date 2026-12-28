// Child process for the cross-process race tests (routes/userKeepsRace.test.ts): serves the trash
// routes on its own database connection to the same SQLite file as the parent test
// (TRAVEL_ALBUM_TEST_DB_PATH, inherited), then prints its port.
import express from 'express';
import { authMiddleware } from '../src/middleware/auth';
import { globalErrorHandler } from '../src/middleware/errorHandler';
import trashRouter from '../src/routes/trash';
import { getDb } from '../src/database';

getDb();
const app = express();
app.use(express.json());
app.use(authMiddleware);
app.use('/api', trashRouter);
app.use(globalErrorHandler);
const server = app.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(`PORT ${typeof addr === 'object' && addr ? addr.port : 0}\n`);
});
