# Hardening bench server (also the Task 5/7 bench server). Serves www/ for every Host, logs every request
# (Host, path, Upgrade) to hits.jsonl, answers /redir?to=, /ws* (WebSocket handshake),
# and /hits (the log as JSON).
import base64, hashlib, json, os, sys, threading, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "www")
LOG = sys.argv[2] if len(sys.argv) > 2 else "hits.jsonl"
LOCK = threading.Lock()
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript", ".gif": "image/gif", ".css": "text/css", ".webm": "video/webm", ".mp4": "video/mp4"}
GIF = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def record(self):
        hit = {"t": time.time(), "host": self.headers.get("Host", ""), "path": self.path,
               "upgrade": self.headers.get("Upgrade", ""), "method": self.command}
        with LOCK, open(LOG, "a") as f:
            f.write(json.dumps(hit) + "\n")
    def send(self, code, body=b"", ctype="text/plain", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        self.record()
        u = urlparse(self.path)
        if u.path == "/hits":
            with LOCK:
                lines = open(LOG).read().splitlines() if os.path.exists(LOG) else []
            return self.send(200, json.dumps([json.loads(l) for l in lines]).encode(), "application/json")
        if self.headers.get("Upgrade", "").lower() == "websocket":
            key = self.headers.get("Sec-WebSocket-Key", "")
            acc = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", acc)
            self.end_headers()
            self.wfile.flush()
            time.sleep(5)
            self.close_connection = True
            return
        if u.path.startswith("/lists/"):
            # Fixture filter lists (lists/<id>.txt); a missing one is a 404 (a list failure).
            p = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), u.path.lstrip("/")))
            if p.startswith(os.path.join(os.path.dirname(os.path.abspath(__file__)), "lists")) and os.path.isfile(p):
                return self.send(200, open(p, "rb").read(), "text/plain; charset=utf-8")
            return self.send(404, b"not found")
        if u.path == "/echo-lang":
            return self.send(200, json.dumps({"acceptLanguage": self.headers.get("Accept-Language", ""),
                                              "userAgent": self.headers.get("User-Agent", "")}).encode(), "application/json")
        if u.path == "/redir":
            to = parse_qs(u.query).get("to", [""])[0]
            return self.send(302, b"", extra={"Location": to})
        if u.path.endswith(".gif"):
            return self.send(200, GIF, "image/gif")
        if u.path.endswith(".js") and not os.path.exists(os.path.join(ROOT, u.path.lstrip("/"))):
            return self.send(200, b"window.__leak=(window.__leak||0)+1;", "text/javascript",
                             {"Access-Control-Allow-Origin": "*"})
        p = os.path.normpath(os.path.join(ROOT, u.path.lstrip("/")))
        if p.startswith(ROOT) and os.path.isfile(p):
            ext = os.path.splitext(p)[1]
            return self.send(200, open(p, "rb").read(), TYPES.get(ext, "application/octet-stream"))
        # Anything else (e.g. /leak/fetch): 200 with CORS so a leak is visible page-side.
        return self.send(200, b"LEAK", "text/plain", {"Access-Control-Allow-Origin": "*"})

def udp_listener():
    import socket
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    u.bind(("127.0.0.1", 3478))
    while True:
        data, addr = u.recvfrom(2048)
        with LOCK, open(LOG, "a") as f:
            f.write(json.dumps({"t": time.time(), "udp": True, "host": "udp:3478", "path": "udp", "from": str(addr), "len": len(data)}) + "\n")

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8799
    threading.Thread(target=udp_listener, daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
