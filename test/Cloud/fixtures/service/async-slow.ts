/** Async graceful-stop fixture: `/slow` answers after 1.5 s. */
export default {
  async fetch(request: Request) {
    if (new URL(request.url).pathname === "/slow") {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return new Response("done");
    }
    return new Response("ok");
  },
};
