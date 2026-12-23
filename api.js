const NEMER_PROXY_URL = String(process.env.NEMER_PROXY_URL || "").trim().replace(/\/+$/, "");
const NABD_PROXY_SECRET = String(process.env.NABD_PROXY_SECRET || "").trim();

async function nemerRequest(endpoint, options = {}) {
    if (!NEMER_PROXY_URL) {
        throw new Error("NEMER_PROXY_URL is missing from the Render environment.");
    }
    if (!NABD_PROXY_SECRET) {
        throw new Error("NABD_PROXY_SECRET is missing from the Render environment.");
    }

    let proxyUrl;
    try {
        proxyUrl = new URL(NEMER_PROXY_URL);
    } catch {
        throw new Error("NEMER_PROXY_URL is not a valid URL.");
    }
    if (proxyUrl.protocol !== "https:") {
        throw new Error("NEMER_PROXY_URL must use HTTPS.");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 15000);

    let response;
    let responseText;
    try {
        response = await fetch(
            NEMER_PROXY_URL + endpoint,
            {
                method: options.method || "GET",
                headers: {
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                    "x-nabd-proxy-secret": NABD_PROXY_SECRET
                },
                body: options.body !== undefined
                    ? JSON.stringify(options.body)
                    : undefined,
                signal: controller.signal
            }
        );
        // Keep the timeout active until the response body has been consumed.
        responseText = await response.text();
    } catch (error) {
        const networkError = new Error(
            error && error.name === "AbortError"
                ? "انتهت مهلة الاتصال بخدمة Nemer Card."
                : "Nemer Card proxy network error: " + (error?.message || "unknown fetch error")
        );
        // The request may have reached Nemer even though its response was lost.
        networkError.outcomeUnknown = true;
        throw networkError;
    } finally {
        clearTimeout(timeout);
    }

    let data = {};
    if (responseText && responseText.trim()) {
        try {
            data = JSON.parse(responseText);
        } catch {
            if (response.ok) {
                const error = new Error("Nemer Card returned an invalid JSON response.");
                error.outcomeUnknown = true;
                throw error;
            }
        }
    } else if (response.ok) {
        const error = new Error("Nemer Card returned an empty response.");
        error.outcomeUnknown = true;
        throw error;
    }

    const redactSecrets = value => {
        let safeValue = String(value);
        for (const secret of [NABD_PROXY_SECRET, process.env.NEMER_API_TOKEN]) {
            if (secret) safeValue = safeValue.split(secret).join("[REDACTED]");
        }
        return safeValue;
    };

    if (!response.ok) {
        const apiMessage = data.message || data.error || data.detail || "";
        const apiCode = data.code !== undefined ? " (code " + data.code + ")" : "";
        const safeMessage = redactSecrets(apiMessage || responseText.slice(0, 240) || response.statusText || "No response details")
            .replace(/\s+/g, " ")
            .slice(0, 240);
        const error = new Error("Nemer Card API HTTP " + response.status + apiCode + ": " + safeMessage);
        // A provider-side 5xx can occur after an order has already been accepted.
        if (response.status >= 500) error.outcomeUnknown = true;
        throw error;
    }

    if (String(data?.status || "").toLowerCase() === "error") {
        const apiMessage = data.message || data.error || data.detail || "The provider rejected the request.";
        const safeMessage = redactSecrets(apiMessage)
            .replace(/\s+/g, " ")
            .slice(0, 240);
        throw new Error("Nemer Card API error: " + safeMessage);
    }

    return data;
}

async function getNemerProducts() {
    // الأسعار والمنتجات تُجلب مباشرة من Nemer عبر Cloudflare Worker دائمًا.
    // لا نستخدم Cache هنا حتى لا يتم تنفيذ طلب أو تسعير اعتمادًا على سعر قديم.
    const response = await nemerRequest("/client/api/products");

    if (Array.isArray(response)) return response;
    if (Array.isArray(response?.products)) return response.products;
    if (Array.isArray(response?.data)) return response.data;
    if (Array.isArray(response?.results)) return response.results;
    if (Array.isArray(response?.data?.products)) return response.data.products;
    if (Array.isArray(response?.data?.results)) return response.data.results;

    throw new Error("Nemer Card returned an unexpected products response format.");
}

async function getNemerProfile() {
    return await nemerRequest("/client/api/profile");
}

async function createNemerOrder(productId, params = {}) {
    return await nemerRequest(
        "/client/api/newOrder/" + encodeURIComponent(String(productId)),
        {
            method: "POST",
            body: params
        }
    );
}

async function checkNemerOrders(orderIds) {
    // Nemer commonly uses numeric order IDs; preserve those as numbers while
    // safely quoting any non-numeric IDs instead of constructing invalid JSON.
    const normalizedIds = orderIds.map(id => {
        const value = String(id);
        return /^\d+$/.test(value) ? Number(value) : value;
    });
    const orders = JSON.stringify(normalizedIds);

    return await nemerRequest(
        `/client/api/check?orders=${encodeURIComponent(orders)}`
    );
}

module.exports = {
    getNemerProducts,
    getNemerProfile,
    createNemerOrder,
    checkNemerOrders
};
