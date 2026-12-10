# Serves web/ on 127.0.0.1:8800 for tailscale serve --https=8450 (tailnet only).
import functools, http.server, os
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("127.0.0.1", 8800), functools.partial(H, directory=root)).serve_forever()
