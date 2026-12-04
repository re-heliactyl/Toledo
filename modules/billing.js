const express = require('express');
const Stripe = require('stripe');
const loadConfig = require('../handlers/config');
const settings = loadConfig('./config.toml');
const log = require('../handlers/log');
const { validate, schemas } = require('../handlers/validate');
const createAuthz = require('../handlers/authz');
const { financialRateLimit } = require('../handlers/rateLimit');
const InvoiceGenerator = require('./invoice');
const {
  DiscountError,
  resolveDiscount,
  applyDiscount,
  claimRedemption,
  notifyRedemption,
  serializePublicDiscount,
} = require('../handlers/discounts');
const { isInvoiceTransaction, toInvoice } = require('../handlers/billingLedger');

const HeliactylModule = {
  "name": "Billing",
  "version": "1.1.2",
  "api_level": 4,
  "target_platform": "11.0.0",
  "description": "Core module",
  "author": {
    "name": "Matt James",
    "email": "me@ether.pizza",
    "url": "https://ether.pizza"
  },
  "contributors": [
    {
      "name": "aachul123",
      "email": "ludo@overnode.fr",
      "url": "https://achul123.pages.dev/"
    }
  ],
  "dependencies": [],
  "permissions": [],
  "routes": [],
  "config": {},
  "hooks": [],
  "tags": ['core'],
  "license": "MIT"
};

// Helper to get fresh Stripe instance if key changes
let currentStripeKey = settings?.api?.client?.stripe?.secret_key;
let stripeInstance = new Stripe(currentStripeKey || 'sk_test_mock_key');

function getStripe() {
  const latestKey = settings?.api?.client?.stripe?.secret_key;
  if (latestKey !== currentStripeKey) {
    currentStripeKey = latestKey;
    stripeInstance = new Stripe(latestKey || 'sk_test_mock_key');
  }
  return stripeInstance;
}

const COIN_PURCHASE_OPTIONS = [
  { amount: 1000, price_eur: 1.79 },
  { amount: 2500, price_eur: 3.99 },
  { amount: 5000, price_eur: 5.99 },
  { amount: 10000, price_eur: 9.99 },
  { amount: 25000, price_eur: 19.99 }
];

const BUNDLES = {
  starter: {
    name: "Explorer",
    price_eur: 7.99,
    resources: {
      ram: 16384, // 16 GB
      disk: 102400, // 100 GB
      cpu: 300, // 300%
      servers: 2,
      coins: 1000
    }
  },
  network: {
    name: "Network",
    price_eur: 37.99,
    resources: {
      ram: 65536, // 64 GB
      disk: 409600, // 400 GB
      cpu: 1200, // 1200%
      servers: 8,
      coins: 3500
    }
  },
  enterprise: {
    name: "Unlimited",
    price_eur: 99.99,
    resources: {
      ram: 163840, // 160 GB
      disk: 1024000, // 1000 GB
      cpu: 2400, // 2400%
      servers: 20,
      coins: 10000
    }
  }
};

class BillingManager {
  constructor(db) {
    this.db = db;
  }

  async isSessionProcessed(sessionId) {
    return await this.db.transaction.findUnique({
      where: { externalId: sessionId }
    });
  }

  async getCreditBalance(userId) {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { creditUsd: true }
    });
    return user?.creditUsd ?? 0;
  }

  async addCreditBalance(userId, amount) {
    const user = await this.db.user.update({
      where: { id: userId },
      data: { creditUsd: { increment: parseFloat(amount) } }
    });
    return user.creditUsd;
  }

  async getCoinBalance(userId) {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { coins: true }
    });
    return user?.coins ?? 0;
  }

  async addCoins(userId, amount) {
    const user = await this.db.user.update({
      where: { id: userId },
      data: { coins: { increment: parseInt(amount) } }
    });
    return user.coins;
  }

  async removeCoins(userId, amount) {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { coins: true }
    });
    if (!user || user.coins < amount) throw new Error('Insufficient funds');

    const updatedUser = await this.db.user.update({
      where: { id: userId },
      data: { coins: { decrement: parseInt(amount) } }
    });
    return updatedUser.coins;
  }

  async getTransactionHistory(userId) {
    return await this.db.transaction.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' }
    });
  }

  async logTransaction(userId, type, details, amount, externalId = null) {
    // Schema uses Int for amount. Convert EUR to cents if applicable, else use as is.
    const amountVal = (type === 'credit_purchase' || type === 'credit_spend')
      ? Math.round(amount * 100)
      : Math.round(amount);

    return await this.db.transaction.create({
      data: {
        userId,
        type,
        amount: amountVal,
        description: details.description || details.name || type,
        details: JSON.stringify(details),
        externalId: externalId
      }
    });
  }

  async addResources(userId, resources) {
    const user = await this.db.user.update({
      where: { id: userId },
      data: {
        extraRam: { increment: resources.ram || 0 },
        extraDisk: { increment: resources.disk || 0 },
        extraCpu: { increment: resources.cpu || 0 },
        extraServers: { increment: resources.servers || 0 }
      }
    });

    return {
      ram: user.extraRam,
      disk: user.extraDisk,
      cpu: user.extraCpu,
      servers: user.extraServers
    };
  }

  async applyBundle(userId, bundleId) {
    const bundle = BUNDLES[bundleId];
    if (!bundle) throw new Error('Invalid bundle ID');

    // Use a transaction for the entire bundle application
    await this.db.$transaction(async (tx) => {
      // Add resources
      await tx.user.update({
        where: { id: userId },
        data: {
          extraRam: { increment: bundle.resources.ram || 0 },
          extraDisk: { increment: bundle.resources.disk || 0 },
          extraCpu: { increment: bundle.resources.cpu || 0 },
          extraServers: { increment: bundle.resources.servers || 0 },
          coins: { increment: bundle.resources.coins || 0 }
        }
      });

      // Log the bundle purchase
      await tx.transaction.create({
        data: {
          userId,
          type: 'purchase',
          amount: Math.round(bundle.price_eur * 100),
          description: `Bundle ${bundle.name}`,
          details: JSON.stringify({
            bundle: bundleId,
            name: bundle.name,
            price_eur: bundle.price_eur,
            resources: bundle.resources,
            currency: 'EUR',
            payment_method: 'Internal Credit',
            item_type: 'bundle',
            quantity: 1,
            unit_price: bundle.price_eur
          })
        }
      });
    });

    return true;
  }

  async createCheckoutSession(userId, amount, userEmail, currency = 'eur') {
    const amountVal = parseFloat(amount);
    const curr = (currency || 'eur').toLowerCase();
    const isEur = curr === 'eur';
    const desc = isEur ? "Add " + amountVal.toFixed(2) + " € credit to your account" : "Add $" + amountVal.toFixed(2) + " credit to your account";
    const session = await getStripe().checkout.sessions.create({
      customer_email: userEmail,
      payment_method_types: ['card', 'link', 'paypal'],
      line_items: [
        {
          price_data: {
            currency: curr,
            product_data: {
              name: 'Credit Balance',
              description: desc,
            },
            unit_amount: Math.round(amountVal * 100),
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      success_url: `${settings.website.domain}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${settings.website.domain}/billing`,
      metadata: {
        userId: userId,
        type: 'credit_purchase',
        amount_eur: isEur ? amountVal : undefined,
        amount_usd: !isEur ? amountVal : undefined,
        amount: amountVal,
        currency: curr.toUpperCase()
      },
    });

    return session;
  }
}

module.exports.HeliactylModule = HeliactylModule;
module.exports.COIN_PURCHASE_OPTIONS = COIN_PURCHASE_OPTIONS;
module.exports.load = async function (app, db) {
  const router = express.Router();
  const billingManager = new BillingManager(db);
  const authz = createAuthz(db);

  // Every billing route lives under /billing; scoping the session check keeps
  // other /api/v5 routes (public or API-key) registered after this router reachable.
  router.use('/billing', authz.requireSession);

  // Get user's balances and purchase options
  router.get('/billing/info', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      const userId = authz.getSessionUser(req).id;
      const creditBalance = await billingManager.getCreditBalance(userId);
      const coinBalance = await billingManager.getCoinBalance(userId);

      // Annotate coin packages with the best automatic promotion for this user.
      const coinPackages = await Promise.all(COIN_PURCHASE_OPTIONS.map(async (pkg) => {
        const discount = await resolveDiscount(db, { userId, target: 'coins', priceEur: pkg.price_eur });
        if (!discount) return { ...pkg, discounted_price_eur: pkg.price_eur, discount: null };
        const pricing = applyDiscount(discount, pkg.price_eur);
        return { ...pkg, discounted_price_eur: pricing.finalPrice, discount: serializePublicDiscount(discount) };
      }));

      res.json({
        balances: {
          credit_eur: creditBalance,
          credit_usd: creditBalance, // Backward compatibility for frontend
          coins: coinBalance
        },
        currency: 'EUR',
        coin_packages: coinPackages,
        bundles: BUNDLES
      });
    } catch (error) {
      console.error('Error fetching billing info:', error);
      res.status(500).json({ error: 'Failed to fetch billing information' });
    }
  });

  const requireTosAcceptance = (req, res, next) => {
    if (req.body?.tosAccepted !== true) {
      return res.status(400).json({
        error: 'Terms of Service acceptance is required before making a purchase',
        code: 'TOS_NOT_ACCEPTED',
      });
    }
    next();
  };

  // Create checkout session for adding credit
  router.post('/billing/checkout', requireTosAcceptance, validate(schemas.billingCheckout), async (req, res) => {
    try {
      const amount = req.body.amount_eur !== undefined ? req.body.amount_eur : req.body.amount_usd;
      const currency = (req.body.amount_usd !== undefined && req.body.amount_eur === undefined) ? 'usd' : 'eur';

      const session = await billingManager.createCheckoutSession(
        req.session.userinfo.id,
        amount,
        req.session.userinfo.email,
        currency
      );

      res.json({
        sessionId: session.id,
        url: session.url
      });
    } catch (error) {
      console.error('Error creating checkout session:', error);
      res.status(500).json({ error: 'Failed to create checkout session' });
    }
  });

  router.get('/billing/verify-checkout', validate(schemas.checkoutSessionQuery, 'query'), async (req, res) => {
    try {
      const { session_id } = req.query;
      if (!session_id) {
        return res.status(400).json({ error: 'Missing session_id' });
      }

      // Check if session was already processed (via externalId on Transaction)
      const isProcessed = await billingManager.isSessionProcessed(session_id);
      if (isProcessed) {
        return res.status(400).json({ error: 'This payment has already been processed' });
      }

      const session = await getStripe().checkout.sessions.retrieve(session_id);

      // Verify payment status, session mode/type, and user
      if (session.payment_status !== 'paid') {
        return res.status(400).json({ error: 'Payment not completed' });
      }

      if (session.mode !== 'payment' || session.metadata?.type !== 'credit_purchase') {
        return res.status(400).json({ error: 'Invalid checkout session type' });
      }

      if (session.metadata?.userId !== req.session.userinfo.id) {
        return res.status(403).json({ error: 'Unauthorized payment session' });
      }

      const currency = (session.metadata.currency || (session.metadata.amount_usd ? 'USD' : 'EUR')).toUpperCase();
      const rawAmount = session.metadata.amount_eur || session.metadata.amount_usd || session.metadata.amount;
      const amountVal = parseFloat(rawAmount);
      if (!Number.isFinite(amountVal) || amountVal <= 0) {
        return res.status(400).json({ error: 'Invalid checkout session amount' });
      }

      // --- Capture payment method & customer details from Stripe ---
      let paymentMethodLabel = 'Card';
      let firstName = '';
      let lastName = '';

      try {
        // Get customer details from session
        const customerDetails = session.customer_details;
        if (customerDetails?.name) {
          const nameParts = customerDetails.name.trim().split(/\s+/);
          firstName = nameParts[0] || '';
          lastName = nameParts.slice(1).join(' ') || '';
        }

        // Get payment method from the payment intent
        if (session.payment_intent) {
          const paymentIntent = await getStripe().paymentIntents.retrieve(
            session.payment_intent,
            { expand: ['payment_method'] }
          );

          const pm = paymentIntent.payment_method;
          if (pm?.type === 'card') {
            const wallet = pm.card?.wallet?.type;
            if (wallet === 'apple_pay') {
              paymentMethodLabel = 'Apple Pay';
            } else {
              const brand = pm.card?.brand;
              paymentMethodLabel = brand
                ? `Card ${brand.charAt(0).toUpperCase() + brand.slice(1)}`
                : 'Card';
            }
          } else if (pm?.type) {
            paymentMethodLabel = pm.type;
          }
        }
      } catch (err) {
        console.error('Failed to retrieve payment details from Stripe:', err);
      }

      // Enrich transaction details
      const transactionDetails = {
        checkout_session: session_id,
        amount_eur: currency === 'EUR' ? amountVal : undefined,
        amount_usd: currency === 'USD' ? amountVal : undefined,
        amount: amountVal,
        currency,
        first_name: firstName,
        last_name: lastName,
        payment_method: paymentMethodLabel,
        item_type: 'credit',
        quantity: 1,
        unit_price: amountVal
      };

      // Add credit and log transaction atomically
      await db.$transaction(async (tx) => {
        // Double check within transaction
        const alreadyProcessed = await tx.transaction.findUnique({
          where: { externalId: session_id }
        });
        if (alreadyProcessed) throw new Error('ALREADY_PROCESSED');

        await tx.user.update({
          where: { id: req.session.userinfo.id },
          data: { creditUsd: { increment: amountVal } }
        });

        await tx.transaction.create({
          data: {
            userId: req.session.userinfo.id,
            type: 'purchase',
            amount: Math.round(amountVal * 100),
            description: currency === 'USD' ? ("Credit Top-up ($" + amountVal.toFixed(2) + ")") : ("Credit Top-up (" + amountVal.toFixed(2) + " €)"),
            details: JSON.stringify(transactionDetails),
            externalId: session_id
          }
        });
      });

      // Log the successful payment
      log('payment_success',
        `User ${req.session.userinfo.id} added ${amountVal.toFixed(2)} ${currency} credit balance via Stripe Checkout (${paymentMethodLabel})`
      );

      res.json({
        success: true,
        transaction: {
          id: session_id,
          amount_eur: currency === 'EUR' ? amountVal : undefined,
          amount_usd: currency === 'USD' ? amountVal : undefined,
          currency,
          date: new Date().toISOString(),
          status: 'completed',
          method: paymentMethodLabel
        }
      });
    } catch (error) {
      if (error.message === 'ALREADY_PROCESSED') {
        return res.status(400).json({ error: 'This payment has already been processed' });
      }
      console.error('Error verifying checkout:', error);
      res.status(500).json({ error: 'Failed to verify checkout' });
    }
  });

  // Purchase coins with credit balance
  router.post('/billing/purchase-coins', requireTosAcceptance, validate(schemas.purchaseCoins), async (req, res) => {
    try {
      const { package_id, discount_code } = req.body;
      const userId = req.session.userinfo.id;

      const pkg = COIN_PURCHASE_OPTIONS.find(p => p.amount === package_id);
      if (!pkg) {
        return res.status(400).json({ error: 'Invalid package selected' });
      }

      const buy = async (discount) => {
        const pricing = discount ? applyDiscount(discount, pkg.price_eur) : null;
        const price = pricing ? pricing.finalPrice : pkg.price_eur;
        const discountDetails = discount ? {
          id: discount.id,
          name: discount.name,
          code: discount.code || null,
          original_price_eur: pricing.originalPrice,
          saved_eur: pricing.savedAmount
        } : undefined;

        const creditBalance = await billingManager.getCreditBalance(userId);
        if (creditBalance < price) {
          throw new Error('INSUFFICIENT_CREDIT');
        }

        let transaction;
        await db.$transaction(async (tx) => {
          // Atomically deduct credit only if user has sufficient balance
          const updateResult = await tx.user.updateMany({
            where: {
              id: userId,
              creditUsd: { gte: price }
            },
            data: {
              creditUsd: { decrement: price },
              coins: { increment: pkg.amount }
            }
          });

          if (updateResult.count === 0) {
            throw new Error('INSUFFICIENT_CREDIT');
          }

          if (discount) {
            await claimRedemption(tx, { discount, userId, target: 'coins', pricing });
          }

          // Log the credit spending
          await tx.transaction.create({
            data: {
              userId,
              type: 'spend',
              amount: Math.round(price * 100),
              description: `Bought ${pkg.amount} Coins`,
              details: JSON.stringify({
                description: `Bought ${pkg.amount} Coins`,
                price_eur: price,
                currency: 'EUR',
                discount: discountDetails
              })
            }
          });

          // Log the coin purchase
          transaction = await tx.transaction.create({
            data: {
              userId,
              type: 'purchase',
              amount: pkg.amount,
              description: `Purchase of ${pkg.amount} Coins`,
              details: JSON.stringify({
                package_amount: pkg.amount,
                price_eur: price,
                currency: 'EUR',
                payment_method: 'Internal Credit',
                item_type: 'coins',
                quantity: pkg.amount,
                unit_price: price / pkg.amount,
                discount: discountDetails
              })
            }
          });
        });
        notifyRedemption(discount);
        return { transaction, price, discountDetails };
      };

      const discount = await resolveDiscount(db, { userId, target: 'coins', code: discount_code, priceEur: pkg.price_eur });
      let result;
      try {
        result = await buy(discount);
      } catch (error) {
        // An automatic promotion can run out between quoting and claiming: fall back to the list price.
        if (!(error instanceof DiscountError) || !discount || discount_code) throw error;
        result = await buy(null);
      }
      const { transaction, price, discountDetails } = result;

      res.json({
        success: true,
        transaction,
        price_eur: price,
        discount: discountDetails || null,
        new_credit_balance: await billingManager.getCreditBalance(userId),
        new_coin_balance: await billingManager.getCoinBalance(userId)
      });
    } catch (error) {
      if (error.message === 'INSUFFICIENT_CREDIT') {
        return res.status(402).json({ error: 'Insufficient credit balance' });
      }
      if (error instanceof DiscountError) {
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      console.error('Error purchasing coins:', error);
      res.status(500).json({ error: 'Failed to purchase coins' });
    }
  });

  // Transfer coins to another user
  router.post('/billing/transfer-coins', financialRateLimit, validate(schemas.coinTransfer), async (req, res) => {
    try {
      if (settings.api?.client?.coins?.transfer?.enabled === false) {
        return res.status(403).json({ error: 'Coin transfers are currently disabled' });
      }
      const { recipientEmail, amount } = req.body;
      const userId = authz.getSessionUser(req).id;

      const senderCoins = await billingManager.getCoinBalance(userId);
      if (senderCoins < amount) {
        return res.status(402).json({ error: 'Insufficient coin balance' });
      }

      // Find recipient by email or ID?
      // Original code said: const recipientId = recipientEmail; // Using ID as the identifier
      // I'll try to find user by email if it looks like one, or by ID.
      let recipient;
      if (recipientEmail.includes('@')) {
        recipient = await db.user.findUnique({ where: { email: recipientEmail } });
      } else {
        recipient = await db.user.findUnique({ where: { id: recipientEmail } });
      }

      if (!recipient) {
        return res.status(404).json({ error: 'Recipient not found' });
      }

      const recipientId = recipient.id;

      if (recipientId === userId) {
        return res.status(400).json({ error: 'You cannot transfer coins to yourself' });
      }

      await db.$transaction(async (tx) => {
        const debited = await tx.user.updateMany({
          where: { id: userId, coins: { gte: amount } },
          data: { coins: { decrement: amount } }
        });
        if (debited.count !== 1) throw new Error('INSUFFICIENT_FUNDS');

        await tx.user.update({ where: { id: recipientId }, data: { coins: { increment: amount } } });

        await tx.transaction.create({
          data: {
            userId: userId,
            type: 'transfer_out',
            amount: -amount,
            description: `Transfer to ${recipientId}`
          }
        });
        await tx.transaction.create({
          data: {
            userId: recipientId,
            type: 'transfer_in',
            amount,
            description: `Transfer from ${userId}`
          }
        });
      });

      res.json({
        success: true,
        new_balance: await billingManager.getCoinBalance(userId)
      });

    } catch (error) {
      if (error.message === 'INSUFFICIENT_FUNDS') {
        return res.status(402).json({ error: 'Insufficient coin balance' });
      }
      console.error('Error transferring coins:', error);
      res.status(500).json({ error: error.message || 'Failed to transfer coins' });
    }
  });

  // Purchase bundle with credit balance
  router.post('/billing/purchase-bundle', requireTosAcceptance, validate(schemas.bundlePurchase), async (req, res) => {
    try {
      const { bundle_id } = req.body;
      const userId = req.session.userinfo.id;

      const bundle = BUNDLES[bundle_id];
      if (!bundle) return res.status(400).json({ error: 'Invalid bundle' });

      const creditBalance = await billingManager.getCreditBalance(userId);
      if (creditBalance < bundle.price_eur) {
        return res.status(402).json({ error: 'Insufficient credit balance' });
      }

      // Atomically deduct credit and apply bundle inside transaction
      await db.$transaction(async (tx) => {
        const updateResult = await tx.user.updateMany({
          where: {
            id: userId,
            creditUsd: { gte: bundle.price_eur }
          },
          data: {
            creditUsd: { decrement: bundle.price_eur },
            extraRam: { increment: bundle.resources.ram || 0 },
            extraDisk: { increment: bundle.resources.disk || 0 },
            extraCpu: { increment: bundle.resources.cpu || 0 },
            extraServers: { increment: bundle.resources.servers || 0 },
            coins: { increment: bundle.resources.coins || 0 }
          }
        });

        if (updateResult.count === 0) {
          throw new Error('INSUFFICIENT_CREDIT');
        }

        await tx.transaction.create({
          data: {
            userId,
            type: 'purchase',
            amount: Math.round(bundle.price_eur * 100),
            description: `Bundle ${bundle.name}`,
            details: JSON.stringify({
              bundle: bundle_id,
              name: bundle.name,
              price_eur: bundle.price_eur,
              resources: bundle.resources,
              currency: 'EUR',
              payment_method: 'Internal Credit',
              item_type: 'bundle',
              quantity: 1,
              unit_price: bundle.price_eur
            })
          }
        });
      });

      const user = await db.user.findUnique({
        where: { id: userId },
        select: { extraRam: true, extraDisk: true, extraCpu: true, extraServers: true }
      });

      res.json({
        success: true,
        new_credit_balance: await billingManager.getCreditBalance(userId),
        new_resources: {
          ram: user.extraRam,
          disk: user.extraDisk,
          cpu: user.extraCpu,
          servers: user.extraServers
        },
        new_coin_balance: await billingManager.getCoinBalance(userId)
      });
    } catch (error) {
      if (error.message === 'INSUFFICIENT_CREDIT') {
        return res.status(402).json({ error: 'Insufficient credit balance' });
      }
      console.error('Error purchasing bundle:', error);
      res.status(500).json({ error: 'Failed to purchase bundle' });
    }
  });

  // Get transaction history
  router.get('/billing/transactions', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      const userId = req.session.userinfo.id;
      const transactions = await billingManager.getTransactionHistory(userId);

      res.json({
        transactions: transactions.map(t => ({
          ...t,
          timestamp: t.createdAt.toISOString(),
          details: JSON.parse(t.details || '{}')
        }))
      });
    } catch (error) {
      console.error('Error fetching transactions:', error);
      res.status(500).json({ error: 'Failed to fetch transaction history' });
    }
  });

  // Get invoices (all 'purchase' type transactions)
  router.get('/billing/invoices', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      const userId = req.session.userinfo.id;
      const transactions = await billingManager.getTransactionHistory(userId);

      const invoices = transactions
        .filter(t => isInvoiceTransaction(t))
        .map(toInvoice);

      res.json({ invoices });
    } catch (error) {
      console.error('Error fetching invoices:', error);
      res.status(500).json({ error: 'Failed to fetch invoices' });
    }
  });

  // Download invoice as PDF
  router.get('/billing/invoices/:transactionId/download', validate(schemas.transactionIdParam, 'params'), async (req, res) => {
    try {
      const userId = req.session.userinfo.id;
      const { transactionId } = req.params;

      // Fetch transaction and verify ownership
      const transaction = await db.transaction.findUnique({
        where: { id: transactionId }
      });

      if (!transaction) {
        return res.status(404).json({ error: 'Transaction not found' });
      }

      if (transaction.userId !== userId) {
        return res.status(403).json({ error: 'Unauthorized' });
      }

      // Fetch user
      const user = await db.user.findUnique({
        where: { id: userId }
      });

      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Generate invoice PDF
      const invoiceGen = new InvoiceGenerator();
      const raw = await invoiceGen.generateInvoice(transaction, user);
      const pdfBuffer = Buffer.from(raw);

      // Set response headers for PDF download
      const invoiceId = transaction.id.substring(0, 13).toUpperCase();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="invoice-${invoiceId}.pdf"`);
      res.setHeader('Content-Length', pdfBuffer.length);
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Error generating invoice:', error);
      res.status(500).json({ error: 'Failed to generate invoice' });
    }
  });

  // Get coin leaderboard
  router.get('/billing/leaderboard', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      const userId = authz.getSessionUser(req).id;

      // Get top 25 users by coins (exclude banned users)
      const topUsers = await db.user.findMany({
        where: { isBanned: false },
        orderBy: { coins: 'desc' },
        take: 25,
        select: { id: true, username: true, coins: true }
      });

      // Get current user's coins and username
      const currentUser = await db.user.findUnique({
        where: { id: userId },
        select: { coins: true, username: true }
      });

      // Calculate user's rank (number of non-banned users with more coins + 1)
      const higherRankCount = await db.user.count({
        where: { coins: { gt: currentUser.coins }, isBanned: false }
      });
      const userRank = higherRankCount + 1;

      // Check if user is in top 25
      const inTop = topUsers.some(u => u.id === userId);

      // Build leaderboard with rank numbers
      const leaderboard = topUsers.map((user, index) => ({
        rank: index + 1,
        username: user.username,
        coins: user.coins
      }));

      res.json({
        leaderboard,
        userRank: {
          rank: userRank,
          username: currentUser.username,
          coins: currentUser.coins,
          inTop
        }
      });
    } catch (error) {
      console.error('Error fetching leaderboard:', error);
      res.status(500).json({ error: 'Failed to fetch leaderboard' });
    }
  });

  // Mount the router
  app.use('/api/v5', router);
};
