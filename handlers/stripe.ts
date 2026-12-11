import Stripe from "stripe";
import loadConfig from "./config.ts";

interface StripeSettingsShape {
  api?: {
    client?: {
      stripe?: {
        secret_key?: string;
      };
    };
  };
}

const settings = loadConfig("./config.toml");

function readStripeSecretKey(): string | undefined {
  return (settings as unknown as StripeSettingsShape).api?.client?.stripe?.secret_key;
}

let currentStripeKey = readStripeSecretKey();
let stripeInstance = new Stripe(currentStripeKey || "sk_test_mock_key");

/**
 * Returns a shared Stripe SDK instance, refreshing it automatically if the
 * configured secret key changes in `config.toml`.
 */
export function getStripe(): Stripe {
  const latestKey = readStripeSecretKey();
  if (latestKey !== currentStripeKey) {
    currentStripeKey = latestKey;
    stripeInstance = new Stripe(latestKey || "sk_test_mock_key");
  }
  return stripeInstance;
}

export default getStripe;
