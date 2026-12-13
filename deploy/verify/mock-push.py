# 검증용 가짜 push 모니터: 받은 요청의 경로를 /tmp/push.log 에 한 줄씩 적는다.
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        with open('/tmp/push.log', 'a') as f:
            f.write(self.path + '\n')
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"ok":true}')
    def log_message(self, *a):
        pass

HTTPServer(('127.0.0.1', 3001), H).serve_forever()
