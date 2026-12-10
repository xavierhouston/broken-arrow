// Served by the API's route table (src/server/api.ts), which checks the method, the path and who may call it.
import { handle } from '@/server/route.ts';

export const dynamic = 'force-dynamic';

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
export const OPTIONS = handle;
