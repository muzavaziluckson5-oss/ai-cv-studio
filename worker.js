const PACKAGES = {
  basic: {
    name: "Basic CV",
    price: 2,
    aiLimit: 5
  },
  professional: {
    name: "Professional CV",
    price: 3,
    aiLimit: 10
  },
  executive: {
    name: "Executive CV",
    price: 7,
    aiLimit: "unlimited"
  }
};

const PESEPAY_URL =
  "https://api.test.sandbox.pesepay.com/payments-engine/v1";

function json(data, status = 200) {
  return Response.json(data, { status });
}

function getKeys(env) {
  const integrationKey = env.PESEPAY_SANDBOX_INTEGRATION_KEY;
  const encryptionKey = env.PESEPAY_SANDBOX_ENCRYPTION_KEY;

  if (!integrationKey || !encryptionKey) {
    throw new Error("Pesepay Sandbox secrets are missing.");
  }

  const key = new TextEncoder().encode(encryptionKey);

  if (key.length !== 32) {
    throw new Error("Pesepay encryption key must be 32 bytes.");
  }

  return { integrationKey, encryptionKey, key };
}

async function encryptPayload(data, key) {
  const iv = key.slice(0, 16);
  const cryptoKey = await crypto.subtle.importKey(
    "raw", key, "AES-CBC", false, ["encrypt"]
  );

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv },
    cryptoKey,
    new TextEncoder().encode(JSON.stringify(data))
  );

  return btoa(
    String.fromCharCode(...new Uint8Array(encrypted))
  );
}

async function decryptPayload(payload, key) {
  const iv = key.slice(0, 16);
  const cryptoKey = await crypto.subtle.importKey(
    "raw", key, "AES-CBC", false, ["decrypt"]
  );

  const bytes = Uint8Array.from(
    atob(payload),
    char => char.charCodeAt(0)
  );

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv },
    cryptoKey,
    bytes
  );

  return JSON.parse(
    new TextDecoder().decode(decrypted)
  );
}

async function pesepayStatus(referenceNumber, env) {
  const { integrationKey, key } = getKeys(env);

  const url = new URL(
    `${PESEPAY_URL}/payments/check-payment`
  );
  url.searchParams.set("referenceNumber", referenceNumber);

  const response = await fetch(url, {
    headers: {
      authorization: integrationKey,
      "content-type": "application/json"
    }
  });

  if (!response.ok) {
    throw new Error("Pesepay status check failed.");
  }

  const result = await response.json();
  return decryptPayload(result.payload, key);
}

async function verifyAndMarkPaid(referenceNumber, env) {
  const order = await env.DB.prepare(
    "SELECT * FROM orders WHERE pesepay_reference = ?"
  ).bind(referenceNumber).first();

  if (!order || order.payment_status === "paid") {
    return;
  }

  const result = await pesepayStatus(referenceNumber, env);

  const correctAmount =
    Math.round(Number(result.amountDetails?.amount) * 100) ===
    order.amount_cents;

  const correctCurrency =
    result.amountDetails?.currencyCode === order.currency;

  if (
    result.transactionStatus === "SUCCESS" &&
    correctAmount &&
    correctCurrency
  ) {
    await env.DB.prepare(
      `UPDATE orders
       SET payment_status = 'paid',
           paid_at = CURRENT_TIMESTAMP
       WHERE id = ?
       AND payment_status = 'pending'`
    ).bind(order.id).run();
  }
}

async function createCheckout(request, env) {
  const body = await request.json();
  const packageKey = body.packageKey;
  const email = String(body.email || "").trim().toLowerCase();

  const selected = PACKAGES[packageKey];

  if (!selected) {
    return json({ error: "Invalid CV package." }, 400);
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "Enter a valid email address." }, 400);
  }

  const { integrationKey, key } = getKeys(env);
  const orderId = crypto.randomUUID();
  const amountCents = selected.price * 100;
  const origin = new URL(request.url).origin;

  await env.DB.prepare(
    `INSERT INTO orders
     (id, customer_email, package_key, amount_cents, currency)
     VALUES (?, ?, ?, ?, 'USD')`
  ).bind(
    orderId, email, packageKey, amountCents
  ).run();

  const paymentBody = {
    amountDetails: {
      amount: selected.price,
      currencyCode: "USD"
    },
    reasonForPayment: `CV Studio Zimbabwe - ${selected.name}`,
    merchantReference: orderId,
    resultUrl: `${origin}/api/pesepay/result`,
    returnUrl: `${origin}/?payment=returned`
  };

  try {
    const encrypted = await encryptPayload(paymentBody, key);

    const response = await fetch(
      `${PESEPAY_URL}/payments/initiate`,
      {
        method: "POST",
        headers: {
          authorization: integrationKey,
          "content-type": "application/json"
        },
        body: JSON.stringify({ payload: encrypted })
      }
    );

    if (!response.ok) {
      throw new Error("Pesepay checkout request failed.");
    }

    const result = await response.json();

    if (!result.payload) {
      throw new Error("Pesepay returned an invalid response.");
    }

    const transaction = await decryptPayload(result.payload, key);

    if (
      !transaction.referenceNumber ||
      !transaction.redirectUrl
    ) {
      throw new Error("Pesepay did not return checkout details.");
    }

    await env.DB.prepare(
      `UPDATE orders
       SET pesepay_reference = ?,
           checkout_url = ?
       WHERE id = ?`
    ).bind(
      transaction.referenceNumber,
      transaction.redirectUrl,
      orderId
    ).run();

    return json({
      success: true,
      orderId,
      checkoutUrl: transaction.redirectUrl
    });

  } catch (error) {
    await env.DB.prepare(
      `UPDATE orders
       SET payment_status = 'failed'
       WHERE id = ? AND payment_status = 'pending'`
    ).bind(orderId).run();

    throw error;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/api/health") {
        return json({
          ok: true,
          service: "CV Studio API"
        });
      }

      if (
        url.pathname === "/api/packages" &&
        request.method === "GET"
      ) {
        return json({ success: true, packages: PACKAGES });
      }

      if (
        url.pathname === "/api/checkout" &&
        request.method === "POST"
      ) {
        return await createCheckout(request, env);
      }

      if (
        url.pathname === "/api/payment-status" &&
        request.method === "GET"
      ) {
        const orderId = url.searchParams.get("orderId");

        if (!orderId) {
          return json({ error: "Order ID required." }, 400);
        }

        const order = await env.DB.prepare(
          "SELECT * FROM orders WHERE id = ?"
        ).bind(orderId).first();

        if (!order) {
          return json({ error: "Order not found." }, 404);
        }

        if (
          order.payment_status === "pending" &&
          order.pesepay_reference
        ) {
          await verifyAndMarkPaid(
            order.pesepay_reference, env
          );
        }

        const updated = await env.DB.prepare(
          "SELECT payment_status FROM orders WHERE id = ?"
        ).bind(orderId).first();

        return json({
          orderId,
          paymentStatus: updated.payment_status,
          paid: updated.payment_status === "paid"
        });
      }

      if (
        url.pathname === "/api/pesepay/result" &&
        request.method === "POST"
      ) {
        const { integrationKey } = getKeys(env);

        if (
          request.headers.get("authorization") !== integrationKey
        ) {
          return json({ error: "Unauthorized." }, 401);
        }

        const callback = await request.json();

        if (callback.referenceNumber) {
          ctx.waitUntil(
            verifyAndMarkPaid(callback.referenceNumber, env)
          );
        }

        return json({ received: true });
      }

      return env.ASSETS.fetch(request);

    } catch (error) {
      return json({
        error: "Request could not be completed."
      }, 500);
    }
  }
};
