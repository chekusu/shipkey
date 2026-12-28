// The tools of the MCP server (mcp.ts), as tools/list names them. The demo (packages/demo) answers the same ones.

const MAX_WAIT_SECONDS = 50;

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  idempotent?: boolean;
  // Marked for hosts that ask the person before a tool changes what the person is shown (OpenAI's directory requires it here).
  destructive?: boolean;
}

const WHY = { type: "string", minLength: 1, maxLength: 500, description: "Why you ask, in one sentence about the task at hand. The person reads it first." };
const TITLE = { type: "string", maxLength: 80, description: "What the task is called, in a few words, so the person can tell this request from other sessions' (optional)." };

export const TOOLS: Tool[] = [
  {
    name: "get_deployment",
    title: "About this shipkey deployment",
    description: "What this shipkey issuer is: its name, where the person approves, whether a new environment needs an enrolment code, whether deploys wait for a passkey, and the profiles a grant can be for.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true
  },
  {
    name: "list_capabilities",
    title: "Capabilities you can ask for",
    description: "The capabilities this deployment's grants leave out and that an environment can ask for on its own (sending mail, writing DNS, ...): name, what approving does, the worst case, its tier, and whether it is standing (remembered for the environment) or once. Needs this environment's key or a live grant token.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true
  },
  {
    name: "get_status",
    title: "This environment's approval",
    description: "What this environment holds: its approval window and whether a new container renews without the person, its standing capabilities, its live grants and the requests that wait. Needs this environment's key or a live grant token.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true
  },
  {
    name: "request_grant",
    title: "Ask for a grant",
    description: "Ask the person to approve this environment's grant (what the deployment's manifest gives: model APIs through the gateway, values a task reads, ...). Returns a check code and an approval link for the person, and a ticket for wait_for_approval and add_reason. Asks nothing when this environment's approval still holds. Never returns a credential.",
    inputSchema: {
      type: "object",
      properties: {
        why: WHY,
        title: TITLE,
        env: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$", description: "This environment's name as the person will see it, e.g. codex-cloud-myrepo. Ignored when the environment key names it." },
        profile: { type: "string", description: "One of the deployment's profiles, only when the person told you to use it." },
        capabilities: { type: "array", items: { type: "string" }, maxItems: 40, description: "Standing capabilities to have ticked on the approval page; the person decides." },
        enroll_code: { type: "string", maxLength: 200, description: "A new environment's enrolment code, when the person gave you one." },
        note: { type: "string", maxLength: 200, description: "A short label for this session (optional)." }
      },
      required: ["why"],
      additionalProperties: false
    },
    readOnly: false
  },
  {
    name: "request_capability",
    title: "Ask for a capability",
    description: "Ask the person to approve one standing capability for this environment, with its own reason. Asks nothing when the environment holds it already. Capability names come from list_capabilities; never guess one. Needs this environment's key or a live grant token.",
    inputSchema: {
      type: "object",
      properties: {
        capability: { type: "string", maxLength: 41, description: "The capability's name, from list_capabilities." },
        why: WHY,
        title: TITLE
      },
      required: ["capability", "why"],
      additionalProperties: false
    },
    readOnly: false
  },
  {
    name: "add_reason",
    title: "Say why a waiting request asks",
    description: "Add or replace the one-sentence reason on a request that still waits for the person. It changes only the text the person reads beside the request: it approves, grants, revokes and deletes nothing, and the request stays pending until the person decides with their passkey. When the request was sent without a reason, the person gets one more notification carrying it. Calling it again with the same reason changes nothing.",
    inputSchema: {
      type: "object",
      properties: { ticket: { type: "string", description: "The ticket request_grant or request_capability returned." }, why: WHY },
      required: ["ticket", "why"],
      additionalProperties: false
    },
    readOnly: false,
    idempotent: true,
    destructive: true
  },
  {
    name: "wait_for_approval",
    title: "Wait for the person's decision",
    description: "The state of a request: pending, approved, rejected or lapsed. Waits up to `seconds` (at most 50) while it is pending; call it again while it says pending.",
    inputSchema: {
      type: "object",
      properties: {
        ticket: { type: "string", description: "The ticket request_grant or request_capability returned." },
        seconds: { type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS, description: "How long to wait for a decision (default 25)." }
      },
      required: ["ticket"],
      additionalProperties: false
    },
    readOnly: true
  },
  {
    name: "check_deploy",
    title: "A deploy that waits for a passkey",
    description: "The state of a deploy approval (pending, approved, rejected, used, expired) from its link (\"Waiting for a passkey approval: https://.../deploy#ca-...\") or id. Read only: deploys are approved by the person, never by you.",
    inputSchema: {
      type: "object",
      properties: { link: { type: "string", maxLength: 2048, description: "The log line, link or ca-... id." } },
      required: ["link"],
      additionalProperties: false
    },
    readOnly: true
  }
];

function toolList() {
  return TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title: tool.title, readOnlyHint: tool.readOnly, destructiveHint: tool.destructive === true, idempotentHint: tool.readOnly || tool.idempotent === true, openWorldHint: false }
  }));
}

export const TOOL_LIST = toolList();
