import type { TrackReport } from '../../../../../core/domain/report.ts';
import { serveReusableWorkerTask } from '../../../systems/worker-task/public.ts';
import { prepareReportDocument, type PreparedReport } from './preparation.ts';

serveReusableWorkerTask<TrackReport | null, PreparedReport>(globalThis, prepareReportDocument);
