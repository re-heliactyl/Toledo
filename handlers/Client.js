"use strict";

const WebSocket = require("ws");
const axios = require("axios");

class SkyportClientModule {
  constructor(apiUrl, apiKey) {
    this.apiUrl = String(apiUrl || "").replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.socket = null;
    this.token = null;
    this.serverId = null;
    this.eventHandlers = {};
  }

  async getServerDetails(serverId, includeCargo = false, includeNode = true) {
    const includes = ["allocation", "allocations"];
    if (includeNode) includes.push("node");
    if (includeCargo) includes.push("cargo");

    const response = await axios.get(
      `${this.apiUrl}/api/v1/client/servers/${encodeURIComponent(String(serverId))}`,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        params: {
          include: includes.join(","),
        },
      },
    );
    return response.data;
  }

  async fetchWebsocketCredentials(serverId) {
    const response = await axios.get(
      `${this.apiUrl}/api/v1/client/servers/${encodeURIComponent(String(serverId))}/websocket`,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
      },
    );
    return response.data?.attributes || response.data?.data;
  }

  async connectWebSocket(serverId) {
    const creds = await this.fetchWebsocketCredentials(serverId);
    const { token, socket: socketUrl } = creds;
    this.token = token;
    this.serverId = serverId;

    this.socket = new WebSocket(socketUrl);

    this.socket.on("open", () => {
      this.authenticate();
    });

    this.socket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        console.error("[SkyportWS] Invalid WebSocket message:", data.toString());
        return;
      }
      this.handleWebSocketMessage(message);
    });

    this.socket.on("close", () => {
      if (this.eventHandlers.close) {
        this.eventHandlers.close();
      }
    });

    this.socket.on("error", (error) => {
      console.error("[SkyportWS] WebSocket error:", error);
      if (this.eventHandlers.error) {
        this.eventHandlers.error(error);
      }
    });
  }

  authenticate() {
    this.sendToWebSocket("auth", [this.token]);
  }

  sendToWebSocket(event, args) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ event, args }));
    } else {
      console.error("[SkyportWS] WebSocket is not connected");
    }
  }

  handleWebSocketMessage(message) {
    switch (message.event) {
      case "auth success":
        this.sendToWebSocket("send logs", [null]);
        if (this.eventHandlers["auth success"]) {
          this.eventHandlers["auth success"](message.args);
        }
        break;
      case "token expiring":
      case "token expired":
        this.refreshToken();
        break;
      case "status":
      case "console output":
      case "install output":
      case "daemon message":
      case "daemon error":
      case "jwt error":
      case "stats":
        if (this.eventHandlers[message.event]) {
          this.eventHandlers[message.event](message.args);
        }
        break;
      default:
        break;
    }
  }

  async refreshToken() {
    try {
      const creds = await this.fetchWebsocketCredentials(this.serverId);
      this.token = creds.token;
      this.authenticate();
    } catch (error) {
      console.error("[SkyportWS] Error refreshing token:", error);
    }
  }

  on(event, callback) {
    this.eventHandlers[event] = callback;
  }

  requestStats() {
    this.sendToWebSocket("send stats", [null]);
  }

  sendCommand(command) {
    this.sendToWebSocket("send command", [command]);
  }

  setPowerState(state) {
    this.sendToWebSocket("set state", [state]);
  }

  disconnect() {
    if (this.socket) {
      this.socket.close();
    }
  }
}

module.exports = SkyportClientModule;
