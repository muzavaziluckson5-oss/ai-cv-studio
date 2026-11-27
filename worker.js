const PACKAGES = {
  basic: {
    name: "Basic CV",
    price: 2,
    currency: "USD",
    aiLimit: 5,
    duration: "lifetime"
  },
  professional: {
    name: "Professional CV",
    price: 3,
    currency: "USD",
    aiLimit: 10,
    duration: "lifetime"
  },
  executive: {
    name: "Executive CV",
    price: 7,
    currency: "USD",
    aiLimit: "unlimited",
    duration: "lifetime"
  }
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "CV Studio API"
      });
    }

    if (
      url.pathname === "/api/packages" &&
      request.method === "GET"
    ) {
      return Response.json({
        success: true,
        packages: PACKAGES
      });
    }

    return env.ASSETS.fetch(request);
  }
};
