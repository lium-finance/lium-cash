import { handleMcp } from './_lib/agent.js';
import { plansFromEnv } from './_lib/plans.js';

/** POST /api/mcp: the agent connector (Model Context Protocol). See api/_lib/agent.ts. */
export default {
  fetch: (request: Request): Promise<Response> => handleMcp(request, plansFromEnv()),
};
