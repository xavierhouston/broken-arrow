/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** What every API route handler in src/app does: hand the request to the API's route table (src/server/api.ts). */

import { getApi } from './runtime.ts';

export async function handle(request: Request): Promise<Response> {
	return (await getApi()).handle(request);
}
