import WebSocket from "ws";
import axios from "axios";

export interface SkyportWebsocketCredentials {
  token: string;
  socket: string;
}

export interface SkyportWsMessage {
  event: string;
  args?: unknown[];
}

export type SkyportClientEventHandler = (payload?: unknown) => void;

export class SkyportClientModule {
  apiUrl: string;
  apiKey: string;
  socket: WebSocket | null;
  token: string | null;
  serverId: string | number | null;
  eventHandlers: Record<string, SkyportClientEventHandler>;

  constructor(apiUrl: string, apiKey: string) {
    this.apiUrl = String(apiUrl || "").replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.socket = null;
    this.token = null;
    this.serverId = null;
    this.eventHandlers = {};
  }

  async getServerDetails(
    serverId: string | number,
    includeCargo = false,
    includeNode = true,
  ): Promise<unknown> {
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

  async fetchWebsocketCredentials(
    serverId: string | number,
  ): Promise<SkyportWebsocketCredentials> {
    const response = await axios.get<{
      attributes?: SkyportWebsocketCredentials;
      data?: SkyportWebsocketCredentials;
    }>(
      `${this.apiUrl}/api/v1/client/servers/${encodeURIComponent(String(serverId))}/websocket`,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
      },
    );
    const creds = response.data?.attributes || response.data?.data;
    if (!creds) {
      throw new Error("Missing Skyport WebSocket credentials in response");
    }
    return creds;
  }

  async connectWebSocket(serverId: string | number): Promise<void> {
    const creds = await this.fetchWebsocketCredentials(serverId);
    const { token, socket: socketUrl } = creds;
    this.token = token;
    this.serverId = serverId;

    this.socket = new WebSocket(socketUrl);

    this.socket.on("open", () => {
      this.authenticate();
    });

    this.socket.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      const raw = data.toString();
      let message: SkyportWsMessage;
      try {
        message = JSON.parse(raw) as SkyportWsMessage;
      } catch {
        console.error("[SkyportWS] Invalid WebSocket message:", raw);
        return;
      }
      this.handleWebSocketMessage(message);
    });

    this.socket.on("close", () => {
      if (this.eventHandlers.close) {
        this.eventHandlers.close();
      }
    });

    this.socket.on("error", (error: Error) => {
      console.error("[SkyportWS] WebSocket error:", error);
      if (this.eventHandlers.error) {
        this.eventHandlers.error(error);
      }
    });
  }

  authenticate(): void {
    this.sendToWebSocket("auth", [this.token]);
  }

  sendToWebSocket(event: string, args: unknown[]): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ event, args }));
    } else {
      console.error("[SkyportWS] WebSocket is not connected");
    }
  }

  handleWebSocketMessage(message: SkyportWsMessage): void {
    switch (message.event) {
      case "auth success":
        this.sendToWebSocket("send logs", [null]);
        if (this.eventHandlers["auth success"]) {
          this.eventHandlers["auth success"](message.args);
        }
        break;
      case "token expiring":
      case "token expired":
        void this.refreshToken();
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

  async refreshToken(): Promise<void> {
    if (this.serverId === null) return;
    try {
      const creds = await this.fetchWebsocketCredentials(this.serverId);
      this.token = creds.token;
      this.authenticate();
    } catch (error) {
      console.error("[SkyportWS] Error refreshing token:", error);
    }
  }

  on(event: string, callback: SkyportClientEventHandler): void {
    this.eventHandlers[event] = callback;
  }

  requestStats(): void {
    this.sendToWebSocket("send stats", [null]);
  }

  sendCommand(command: string): void {
    this.sendToWebSocket("send command", [command]);
  }

  setPowerState(state: string): void {
    this.sendToWebSocket("set state", [state]);
  }

  disconnect(): void {
    if (this.socket) {
      this.socket.close();
    }
  }
}

export default SkyportClientModule;
