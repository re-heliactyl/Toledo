import loadConfig from "./config.ts";
import axios from "axios";

const settings = loadConfig("./config.toml");

function hexToDecimal(hex: string): number {
  return parseInt(hex.replace("#", ""), 16);
}

/**
 * Log an action to a Discord webhook.
 */
export function log(action: string, message: string): void {
  if (!settings.logging?.status) return;
  if (!settings.logging.actions?.user?.[action] && !settings.logging.actions?.admin?.[action]) return;
  if (!settings.logging.webhook) return;

  axios
    .post(settings.logging.webhook, {
      embeds: [
        {
          color: hexToDecimal("#FFFFFF"),
          title: `Event: \`${action}\``,
          description: message,
          author: {
            name: "Heliactyl Logging",
          },
          thumbnail: {
            url: settings.website?.logo,
          },
        },
      ],
    })
    .catch(() => {});
}

export default log;
