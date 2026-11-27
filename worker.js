export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (
      url.pathname === "/api/health" &&
      request.method === "GET"
    ) {
      return Response.json({
        ok: true,
        service: "CV Studio API"
      });
    }

    return env.ASSETS.fetch(request);
  }
};
