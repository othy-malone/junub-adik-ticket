// Shared by every page script: a small JSON fetch helper.
window.JA = {
  /** POSTs (or GETs, with no body) JSON and throws an Error carrying the server's message. */
  async api(url, body, method) {
    const options = { method: method || (body === undefined ? "GET" : "POST"), headers: {} };
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(url, options);
    } catch {
      throw new Error("No connection. Check your internet and try again.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "Something went wrong. Please try again.");
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  },

  kes(amount) {
    return "KES " + amount.toLocaleString("en-KE");
  },
};
