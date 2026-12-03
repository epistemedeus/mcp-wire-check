import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CARD = {
    "name":"Fixture", "description":"Agent card fixture", "version":"1.0.0",
    "supportedInterfaces":[{"url":"https://example.test/a2a","protocolBinding":"JSONRPC","protocolVersion":"1.0"}],
    "capabilities":{"streaming":False}, "defaultInputModes":["text/plain"], "defaultOutputModes":["text/plain"],
    "skills":[{"id":"echo","name":"Echo","description":"Echoes text","tags":["echo"],"examples":["Echo hello"]}],
}
TOOL = {"name":"echo","inputSchema":{"type":"object","properties":{}}}


class Handler(BaseHTTPRequestHandler):
    def emit(self, status, value=None):
        body = b"" if value is None else json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/units.json":
            return self.emit(200, {"data":[]})
        if self.path in ("/pass.json", "/refuse.json"):
            payload = dict(CARD)
            if self.path == "/refuse.json":
                payload.pop("name")
            return self.emit(200, payload)
        self.emit(404)

    def do_POST(self):
        if self.path not in ("/pass", "/refuse"):
            return self.emit(404)
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        method = request["method"]
        if method == "notifications/initialized":
            return self.emit(202)
        if method == "initialize":
            result = {"protocolVersion":"2025-06-18", "capabilities":{"tools":{}},
                      "serverInfo":{"name":"fixture","version":"1.0.0"}}
        elif method == "tools/list":
            result = {"tools":[TOOL if self.path == "/pass" else {"name":"missing_schema"}]}
        else:
            return self.emit(400)
        self.emit(200, {"jsonrpc":"2.0","id":request["id"],"result":result})


with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
    print(f"http://127.0.0.1:{server.server_port}", flush=True)
    server.serve_forever()
