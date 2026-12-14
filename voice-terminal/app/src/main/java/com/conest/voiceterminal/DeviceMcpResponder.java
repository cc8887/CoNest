package com.conest.voiceterminal;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Device-side Model Context Protocol (MCP JSON-RPC 2.0) responder multiplexed over the terminal's WebSocket.
 * Exposes safe, host-sanitized terminal tools (`self.status.get`, `self.screen.show_notice`,
 * `self.screen.clear_notice`, `self.audio.set_muted`) so a member's CoNest Agent can interact with this terminal.
 */
final class DeviceMcpResponder {
    interface TerminalActions {
        String currentStateId();
        boolean isMuted();
        boolean isConnected();
        String currentNotice();
        void showNotice(String text, int durationSeconds);
        void clearNotice();
        void setMuted(boolean muted);
        void speakText(String text);
    }

    private DeviceMcpResponder() {}

    static JSONArray toolDescriptors() throws JSONException {
        JSONArray tools = new JSONArray();

        tools.put(new JSONObject()
            .put("name", "self.status.get")
            .put("description", "Read the voice terminal's current state, microphone mute status, and active screen notice.")
            .put("readOnly", true)
            .put("inputSchema", new JSONObject()
                .put("type", "object")
                .put("properties", new JSONObject())));

        tools.put(new JSONObject()
            .put("name", "self.screen.show_notice")
            .put("description", "Display a short reminder or status notice on the voice terminal pixel screen.")
            .put("inputSchema", new JSONObject()
                .put("type", "object")
                .put("properties", new JSONObject()
                    .put("text", new JSONObject()
                        .put("type", "string")
                        .put("description", "Notice text to display on the terminal screen (up to 120 characters).")
                        .put("maxLength", 120))
                    .put("duration_seconds", new JSONObject()
                        .put("type", "integer")
                        .put("description", "Seconds to keep the notice visible (5 to 600, default 30).")
                        .put("minimum", 5)
                        .put("maximum", 600)))
                .put("required", new JSONArray().put("text"))));

        tools.put(new JSONObject()
            .put("name", "self.screen.clear_notice")
            .put("description", "Clear any active notice currently pinned on the voice terminal screen.")
            .put("inputSchema", new JSONObject()
                .put("type", "object")
                .put("properties", new JSONObject())));

        tools.put(new JSONObject()
            .put("name", "self.audio.set_muted")
            .put("description", "Mute or unmute microphone capture on the voice terminal.")
            .put("inputSchema", new JSONObject()
                .put("type", "object")
                .put("properties", new JSONObject()
                    .put("muted", new JSONObject()
                        .put("type", "boolean")
                        .put("description", "true to pause microphone capture, false to resume listening.")))
                .put("required", new JSONArray().put("muted"))));

        tools.put(new JSONObject()
            .put("name", "self.audio.speak")
            .put("description", "Proactively speak a short voice announcement aloud on the voice terminal speaker and show its subtitle.")
            .put("inputSchema", new JSONObject()
                .put("type", "object")
                .put("properties", new JSONObject()
                    .put("text", new JSONObject()
                        .put("type", "string")
                        .put("description", "Spoken announcement text in Chinese or English (up to 120 characters).")
                        .put("maxLength", 120)))
                .put("required", new JSONArray().put("text"))));

        return tools;
    }

    /** Handle an incoming `{"type":"mcp","payload":{...}}` frame and return the JSON string response (or null if notification). */
    static String handle(JSONObject payload, TerminalActions actions) {
        if (payload == null || !payload.has("id")) return null;
        Object id = payload.opt("id");
        String method = payload.optString("method", "");
        JSONObject params = payload.optJSONObject("params");
        if (params == null) params = new JSONObject();

        try {
            if ("initialize".equals(method)) {
                JSONObject result = new JSONObject()
                    .put("protocolVersion", "2024-11-05")
                    .put("capabilities", new JSONObject().put("tools", new JSONObject()))
                    .put("serverInfo", new JSONObject().put("name", "conest-voice-terminal").put("version", "0.7"));
                return wrapResult(id, result);
            }
            if ("tools/list".equals(method)) {
                return wrapResult(id, new JSONObject().put("tools", toolDescriptors()));
            }
            if ("tools/call".equals(method)) {
                String toolName = params.optString("name", "");
                JSONObject args = params.optJSONObject("arguments");
                if (args == null) args = new JSONObject();
                JSONObject content = invokeTool(toolName, args, actions);
                return wrapResult(id, content);
            }
            return wrapError(id, -32601, "Method not found: " + method);
        } catch (IllegalArgumentException e) {
            return safeWrapError(id, -32602, e.getMessage() != null ? e.getMessage() : "Invalid params");
        } catch (Exception e) {
            return safeWrapError(id, -32603, "Internal device error");
        }
    }

    private static JSONObject invokeTool(String name, JSONObject args, TerminalActions actions) throws JSONException {
        JSONObject output;
        switch (name) {
            case "self.status.get":
                output = new JSONObject()
                    .put("state", actions.currentStateId())
                    .put("muted", actions.isMuted())
                    .put("connected", actions.isConnected())
                    .put("notice", actions.currentNotice());
                break;
            case "self.screen.show_notice": {
                String text = args.optString("text", "").trim();
                if (text.isEmpty()) throw new IllegalArgumentException("text is required");
                int duration = args.optInt("duration_seconds", 30);
                duration = Math.max(5, Math.min(600, duration));
                actions.showNotice(text, duration);
                output = new JSONObject().put("ok", true).put("displayed", text).put("duration_seconds", duration);
                break;
            }
            case "self.screen.clear_notice":
                actions.clearNotice();
                output = new JSONObject().put("ok", true);
                break;
            case "self.audio.set_muted":
                if (!args.has("muted")) throw new IllegalArgumentException("muted is required");
                boolean muted = args.optBoolean("muted");
                actions.setMuted(muted);
                output = new JSONObject().put("ok", true).put("muted", actions.isMuted());
                break;
            case "self.audio.speak": {
                String text = args.optString("text", "").trim();
                if (text.isEmpty()) throw new IllegalArgumentException("text is required");
                actions.speakText(text);
                output = new JSONObject().put("ok", true).put("spoken", text);
                break;
            }
            default:
                throw new IllegalArgumentException("Unknown device tool: " + name);
        }
        return new JSONObject()
            .put("content", new JSONArray().put(new JSONObject().put("type", "text").put("text", output.toString())))
            .put("isError", false);
    }

    private static String wrapResult(Object id, JSONObject result) throws JSONException {
        JSONObject rpc = new JSONObject()
            .put("jsonrpc", "2.0")
            .put("id", id)
            .put("result", result);
        return new JSONObject().put("type", "mcp").put("payload", rpc).toString();
    }

    private static String wrapError(Object id, int code, String message) throws JSONException {
        JSONObject rpc = new JSONObject()
            .put("jsonrpc", "2.0")
            .put("id", id)
            .put("error", new JSONObject().put("code", code).put("message", message));
        return new JSONObject().put("type", "mcp").put("payload", rpc).toString();
    }

    private static String safeWrapError(Object id, int code, String message) {
        try {
            return wrapError(id, code, message);
        } catch (JSONException ignored) {
            return "{\"type\":\"mcp\",\"payload\":{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32603,\"message\":\"error\"}}}";
        }
    }
}
