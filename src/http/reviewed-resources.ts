import type { FastifyInstance, FastifyReply } from "fastify";

import type { MutationResult, MutationService } from "../application-contracts.js";
import { fail } from "../errors.js";
import { jsonBody, jsonReply, readSignal, validId } from "./admin-json.js";

type Body = Record<string, unknown>;
type Result = Promise<MutationResult>;
type Item = { Params: { resourceId: string } };

interface ResourceActions {
  context?(id: string | null): Result;
  preview(body: Body, signal: AbortSignal): Result;
  create(body: Body): Result;
  update(id: string, body: Body): Result;
  remove(id: string, body: Body): Result;
}

// A preview may materialize defaults on 1024 routes or an IRR snapshot
// containing 100,000 prefixes. Accept the same representation on commit.
const bulkLimits = new Map([
  ["statics", 4 * 1024 * 1024],
  ["defines", 8 * 1024 * 1024],
  // Normalizing the old policy fields materializes both address families.
  ["kernels", 1024 * 1024],
  ["pipes", 1024 * 1024],
]);

export async function respond(reply: FastifyReply, operation: Result): Promise<FastifyReply> {
  const { status, payload } = await operation;
  return jsonReply(reply, status, payload);
}

/** Only read-only previews inherit the lifetime of the HTTP response. Each
 * resource supplies its own validation, applicability and commit semantics. */
function reviewed(app: FastifyInstance, collection: string, actions: ResourceActions): void {
  const path = "/api/" + collection;
  const context = actions.context;
  if (context) {
    app.get<{ Querystring: { id?: string } }>(path + "/editor-context", (request, reply) =>
      respond(reply, context(request.query.id ? validId(request.query.id) : null)),
    );
  }
  const limits = { bodyLimit: bulkLimits.get(collection) };
  app.post(path + "/preview", limits, (request, reply) => respond(reply, actions.preview(jsonBody(request), readSignal(reply))));
  app.post(path, limits, (request, reply) => respond(reply, actions.create(jsonBody(request))));
  app.put<Item>(path + "/:resourceId", limits, (request, reply) =>
    respond(reply, actions.update(validId(request.params.resourceId), jsonBody(request))),
  );
  app.delete<Item>(path + "/:resourceId", (request, reply) =>
    respond(reply, actions.remove(validId(request.params.resourceId), jsonBody(request))),
  );
}

export function registerReviewedResources(app: FastifyInstance, service: MutationService): void {
  reviewed(app, "statics", {
    preview: (body, signal) => service.previewStatic(body, signal),
    create: body => service.createStatic(body),
    update: (id, body) => service.updateStatic(id, body),
    remove: (id, body) => service.deleteStatic(id, body),
  });
  reviewed(app, "pipes", {
    preview: (body, signal) => service.previewPipe(body, signal),
    create: body => service.createPipe(body),
    update: (id, body) => service.updatePipe(id, body),
    remove: (id, body) => service.deletePipe(id, body),
  });
  for (const kind of ["directs", "kernels"] as const) {
    reviewed(app, kind, {
      context: id => service.getSystemProtocolContext(kind, id),
      preview: (body, signal) => service.previewSystemProtocol(kind, body, signal),
      create: body => (kind === "directs" ? service.createDirect(body) : service.createKernel(body)),
      update: (id, body) => (kind === "directs" ? service.updateDirect(id, body) : service.updateKernel(id, body)),
      remove: (id, body) => (kind === "directs" ? service.deleteDirect(id, body) : service.deleteKernel(id, body)),
    });
  }
  reviewed(app, "rpki", {
    context: id => service.getRpkiContext(id),
    preview: (body, signal) => service.previewRpki(body, signal),
    create: body => service.createRpki(body),
    update: (id, body) => service.updateRpki(id, body),
    remove: (id, body) => service.deleteRpki(id, body),
  });
  reviewed(app, "source-policies", {
    context: id => service.getSourcePolicyContext(id ?? undefined),
    preview: (body, signal) => service.previewSourcePolicy(body, signal),
    create: body => service.createSourcePolicy(body),
    update: (id, body) => service.updateSourcePolicy(id, body),
    remove: (id, body) => service.deleteSourcePolicy(id, body),
  });
  app.get<Item & { Querystring: { nodeId?: string } }>("/api/source-policies/:resourceId/plan", (request, reply) =>
    respond(
      reply,
      service.getSourcePolicyPlan(
        validId(request.params.resourceId),
        request.query.nodeId ? validId(request.query.nodeId) : null,
      ),
    ),
  );
  type PolicyTask = { Params: { taskId: string } };
  app.get("/api/source-policy-tasks", (_request, reply) => respond(reply, service.listSourcePolicyTasks()));
  app.get<PolicyTask>("/api/source-policy-tasks/:taskId", (request, reply) =>
    respond(reply, service.getSourcePolicyTask(validId(request.params.taskId))),
  );
  app.post<PolicyTask>("/api/source-policy-tasks/:taskId/confirm", (request, reply) =>
    respond(reply, service.confirmSourcePolicyTask(validId(request.params.taskId), jsonBody(request))),
  );

  for (const kind of ["defines", "functions", "filters"] as const) {
    reviewed(app, kind, {
      context: id => (kind === "defines" ? service.getDefineContext(id) : service.getPolicyContext(kind, id)),
      preview: (body, signal) =>
        kind === "defines" ? service.previewDefine(body, signal) : service.previewPolicy(kind, body, signal),
      create: body => service.createPolicy(kind, body),
      update: (id, body) => service.updatePolicy(kind, id, body),
      remove: (id, body) => service.deletePolicy(kind, id, body),
    });
    if (kind === "filters") continue;
    app.post<Item>("/api/" + kind + "/:resourceId/move", (request, reply) => {
      const body = jsonBody(request);
      const direction = body.direction;
      if (direction !== "up" && direction !== "down") fail(400, "资源移动方向不合法");
      return respond(reply, service.movePolicy(kind, validId(request.params.resourceId), direction, body));
    });
  }
  app.post("/api/defines/irr/resolve", (request, reply) =>
    respond(reply, service.resolveIrrDefine(jsonBody(request), readSignal(reply))),
  );
  app.post<Item>("/api/defines/:resourceId/sync", (request, reply) =>
    respond(reply, service.syncIrrDefine(validId(request.params.resourceId), jsonBody(request))),
  );
}
