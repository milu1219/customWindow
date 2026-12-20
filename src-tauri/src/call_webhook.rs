use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use crate::state::COMMAND_SENDER;
use crate::types::SystemCommand;

const LISTEN_ADDR: &str = "0.0.0.0:9876";

/// Tracks whether playback was paused by an incoming `/call/start` webhook so `/call/end`
/// only resumes media that we paused ourselves.
pub static PAUSED_BY_CALL: AtomicBool = AtomicBool::new(false);

#[derive(Debug, PartialEq, Eq)]
enum CallRoute {
    Start,
    End,
}

fn parse_call_route(request_line: &str) -> Option<CallRoute> {
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?;
    if !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("POST") {
        return None;
    }

    let target = parts.next()?;
    let path = target.split('?').next().unwrap_or(target).trim_end_matches('/');
    match path {
        "/call/start" => Some(CallRoute::Start),
        "/call/end" => Some(CallRoute::End),
        _ => None,
    }
}

fn handle_client(stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

    let mut reader = BufReader::new(&stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }

    // Drain HTTP headers briefly so the peer doesn't get a reset before reading the response.
    let mut header_line = String::new();
    for _ in 0..32 {
        header_line.clear();
        match reader.read_line(&mut header_line) {
            Ok(0) | Err(_) => break,
            Ok(_) if header_line == "\r\n" || header_line == "\n" => break,
            Ok(_) => {}
        }
    }

    let response = match parse_call_route(request_line.trim()) {
        Some(CallRoute::Start) => {
            if let Some(sender) = COMMAND_SENDER.get() {
                let _ = sender.send(SystemCommand::CallStart);
            }
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
        }
        Some(CallRoute::End) => {
            if let Some(sender) = COMMAND_SENDER.get() {
                let _ = sender.send(SystemCommand::CallEnd);
            }
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
        }
        None => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    };

    let mut writer = stream;
    let _ = writer.write_all(response.as_bytes());
    let _ = writer.flush();
}

/// Start the headless background HTTP webhook listener (`0.0.0.0:9876`) for phone call media control.
pub fn start() {
    std::thread::spawn(|| {
        let Ok(listener) = TcpListener::bind(LISTEN_ADDR) else {
            return;
        };

        for stream in listener.incoming() {
            let Ok(stream) = stream else {
                continue;
            };
            handle_client(stream);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{parse_call_route, CallRoute};

    #[test]
    fn parses_get_and_post_call_routes() {
        assert_eq!(parse_call_route("POST /call/start HTTP/1.1"), Some(CallRoute::Start));
        assert_eq!(parse_call_route("GET /call/start HTTP/1.1"), Some(CallRoute::Start));
        assert_eq!(parse_call_route("POST /call/end?source=android HTTP/1.1"), Some(CallRoute::End));
        assert_eq!(parse_call_route("GET /call/end/ HTTP/1.1"), Some(CallRoute::End));
        assert_eq!(parse_call_route("DELETE /call/start HTTP/1.1"), None);
        assert_eq!(parse_call_route("GET /other HTTP/1.1"), None);
        assert_eq!(parse_call_route(""), None);
    }
}
