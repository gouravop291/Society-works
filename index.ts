import * as functions from 'firebase-functions';
import * as admin from 'firebase-admin';

admin.initializeApp();
const db = admin.firestore();

const INITIAL_CASH = 100000;

interface OrderRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  qty: number;
  product: 'CNC' | 'MIS';
  idempotencyKey: string;
}

export const placeVirtualOrder = functions.https.onCall(async (data: OrderRequest, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Login required.');
  const uid = context.auth.uid;
  const qty = Math.floor(Number(data.qty));
  const symbol = String(data.symbol || '').trim().toUpperCase();
  if (!symbol || qty <= 0 || !data.idempotencyKey) {
    throw new functions.https.HttpsError('invalid-argument', 'Invalid order parameters.');
  }

  return db.runTransaction(async (tx) => {
    const idemRef = db.collection('orders').doc(`${uid}_${data.idempotencyKey}`);
    const idemSnap = await tx.get(idemRef);
    if (idemSnap.exists) return idemSnap.data();

    const priceSnap = await tx.get(db.collection('marketPrices').doc(symbol));
    if (!priceSnap.exists) throw new functions.https.HttpsError('not-found', 'Market price unavailable.');
    const execPrice = Number(priceSnap.data()!.price);

    const walletRef = db.collection('wallets').doc(uid);
    const walletSnap = await tx.get(walletRef);
    let cash = walletSnap.exists ? Number(walletSnap.data()!.cash) : INITIAL_CASH;

    const holdingRef = db.collection('holdings').doc(`${uid}_${symbol}`);
    const holdingSnap = await tx.get(holdingRef);
    const prevQty = holdingSnap.exists ? Number(holdingSnap.data()!.qty) : 0;
    const prevAvg = holdingSnap.exists ? Number(holdingSnap.data()!.avgPrice) : 0;

    const gross = +(execPrice * qty).toFixed(2);
    const now = admin.firestore.FieldValue.serverTimestamp();

    if (data.side === 'BUY') {
      if (cash < gross) throw new functions.https.HttpsError('failed-precondition', 'Insufficient virtual cash.');
      cash = +(cash - gross).toFixed(2);
      const newQty = prevQty + qty;
      const newAvg = +(((prevQty * prevAvg) + gross) / newQty).toFixed(2);
      tx.set(walletRef, { uid, cash, updatedAt: now }, { merge: true });
      tx.set(holdingRef, { uid, symbol, qty: newQty, avgPrice: newAvg, product: data.product, updatedAt: now });
      tx.set(db.collection('walletLedger').doc(), { uid, type: 'BUY', symbol, amount: -gross, balanceAfter: cash, createdAt: now });
    } else {
      if (prevQty < qty) throw new functions.https.HttpsError('failed-precondition', 'Insufficient holdings.');
      cash = +(cash + gross).toFixed(2);
      const newQty = prevQty - qty;
      const realizedPnl = +((execPrice - prevAvg) * qty).toFixed(2);
      tx.set(walletRef, { uid, cash, updatedAt: now }, { merge: true });
      if (newQty === 0) tx.delete(holdingRef);
      else tx.set(holdingRef, { qty: newQty, updatedAt: now }, { merge: true });
      tx.set(db.collection('walletLedger').doc(), { uid, type: 'SELL', symbol, amount: gross, balanceAfter: cash, realizedPnl, createdAt: now });
    }

    const orderDoc = { uid, symbol, side: data.side, qty, execPrice, gross, status: 'EXECUTED', createdAt: now };
    tx.set(idemRef, orderDoc);
    return orderDoc;
  });
});

export const resetVirtualAccount = functions.https.onCall(async (_, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Login required.');
  const uid = context.auth.uid;
  await db.collection('wallets').doc(uid).set({ uid, cash: INITIAL_CASH, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  await db.collection('walletLedger').add({ uid, type: 'RESET', symbol: 'WALLET', amount: INITIAL_CASH, balanceAfter: INITIAL_CASH, createdAt: admin.firestore.FieldValue.serverTimestamp() });
  return { cash: INITIAL_CASH };
});

// ==================== SIMBANK & SIMUPI BACKEND ENDPOINTS ====================
import * as crypto from 'crypto';

const SIMUPI_SERVER_SECRET = process.env.SIMUPI_SECRET || 'CHANGE_ME_IN_FIREBASE_SECRET_MANAGER';

function signQrServer(core: string): string {
  return crypto.createHmac('sha256', SIMUPI_SERVER_SECRET).update(core).digest('hex').slice(0, 16).toUpperCase();
}

export const createSimQr = functions.https.onCall(async (data: { merchant: string; upiId: string; item: string; amount: number }, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Login required.');
  const amount = Number(data.amount);
  if (!data.merchant || !amount || amount <= 0) throw new functions.https.HttpsError('invalid-argument', 'Invalid QR fields.');
  const core = `v=1&pa=${encodeURIComponent(data.upiId || 'shop@simupi')}&pn=${encodeURIComponent(data.merchant)}&tn=${encodeURIComponent(data.item || 'Purchase')}&am=${amount.toFixed(2)}`;
  const sig = signQrServer(core);
  return { payload: `SIMUPI://pay?${core}&sig=${sig}`, sig };
});

export const paySimQr = functions.https.onCall(async (data: { payload: string; demoPin: string; idempotencyKey: string }, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Login required.');
  const raw = String(data.payload || '').trim();
  if (/^upi:\/\//i.test(raw) || !raw.startsWith('SIMUPI://pay?')) {
    throw new functions.https.HttpsError('invalid-argument', 'Only signed SIMUPI:// QR codes created by this backend are accepted.');
  }
  const qs = raw.slice('SIMUPI://pay?'.length);
  const sigIdx = qs.lastIndexOf('&sig=');
  if (sigIdx < 0) throw new functions.https.HttpsError('invalid-argument', 'Missing signature.');
  const core = qs.slice(0, sigIdx);
  const sig = qs.slice(sigIdx + 5).toUpperCase();
  if (sig !== signQrServer(core)) throw new functions.https.HttpsError('permission-denied', 'Invalid or tampered SimUPI QR signature.');

  const params = new URLSearchParams(core);
  const amount = Number(params.get('am') || 0);
  const merchant = params.get('pn') || 'SimMerchant';
  const item = params.get('tn') || 'Virtual Purchase';
  const uid = context.auth.uid;

  return db.runTransaction(async (tx) => {
    const walletRef = db.collection('wallets').doc(uid);
    const walletSnap = await tx.get(walletRef);
    const cash = walletSnap.exists ? Number(walletSnap.data()!.cash) : INITIAL_CASH;
    if (cash < amount) throw new functions.https.HttpsError('failed-precondition', 'Insufficient virtual balance.');
    const newCash = +(cash - amount).toFixed(2);
    const now = admin.firestore.FieldValue.serverTimestamp();
    const utr = 'SIMUTR' + Date.now();
    tx.set(walletRef, { uid, cash: newCash, updatedAt: now }, { merge: true });
    tx.set(db.collection('walletLedger').doc(), { uid, type: 'SIMUPI_PAY', symbol: merchant, amount: -amount, balanceAfter: newCash, note: `${item} (${utr})`, createdAt: now });
    return { status: 'SUCCESS', utr, merchant, item, amount, balanceAfter: newCash };
  });
});

export const approveIpoMandate = functions.https.onCall(async (data: { mandateId: string }, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Login required.');
  const uid = context.auth.uid;
  return db.runTransaction(async (tx) => {
    const mRef = db.collection('ipoApplications').doc(data.mandateId);
    const mSnap = await tx.get(mRef);
    if (!mSnap.exists || mSnap.data()!.uid !== uid) throw new functions.https.HttpsError('not-found', 'Mandate not found.');
    const m = mSnap.data()!;
    if (m.status !== 'PENDING') throw new functions.https.HttpsError('failed-precondition', 'Mandate already processed.');
    const walletRef = db.collection('wallets').doc(uid);
    const walletSnap = await tx.get(walletRef);
    const cash = walletSnap.exists ? Number(walletSnap.data()!.cash) : INITIAL_CASH;
    if (cash < m.amount) throw new functions.https.HttpsError('failed-precondition', 'Insufficient virtual cash.');
    const newCash = +(cash - m.amount).toFixed(2);
    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.set(walletRef, { uid, cash: newCash, updatedAt: now }, { merge: true });
    tx.update(mRef, { status: 'MANDATE_ACTIVE', updatedAt: now });
    tx.set(db.collection('walletLedger').doc(), { uid, type: 'ASBA_BLOCK', symbol: m.ipoId, amount: -m.amount, balanceAfter: newCash, createdAt: now });
    return { status: 'MANDATE_ACTIVE', balanceAfter: newCash };
  });
});


// === VIRTUAL BANKING, UPI, MANDATES, DEMAT & ADMIN MODULE ===
// 100% Virtual Simulation Endpoints — Never processes real money, real UPI PINs, or real bank accounts.

export const COLLECTIONS = {
  VIRTUAL_BANK_ACCOUNTS: "virtualBankAccounts",
  VIRTUAL_BANK_STATEMENTS: "virtualBankStatements",
  VIRTUAL_UPI_PROFILES: "virtualUpiProfiles",
  VIRTUAL_UPI_TRANSACTIONS: "virtualUpiTransactions",
  VIRTUAL_UPI_REQUESTS: "virtualUpiRequests",
  VIRTUAL_MANDATES: "virtualMandates",
  MANDATE_EXECUTIONS: "mandateExecutions",
  VIRTUAL_WALLETS: "virtualWallets",
  WALLET_LEDGER: "walletLedger",
  VIRTUAL_BENEFICIARIES: "virtualBeneficiaries",
  VIRTUAL_DEMAT_ACCOUNTS: "virtualDematAccounts",
  DEMAT_HOLDINGS: "dematHoldings",
  DEMAT_TRANSACTIONS: "dematTransactions",
  PAYMENT_RECEIPTS: "paymentReceipts",
  PAYMENT_DISPUTES: "paymentDisputes",
  TRANSACTION_LIMITS: "transactionLimits",
  BANKING_AUDIT_LOGS: "bankingAuditLogs",
} as const;

export interface VirtualTradeAuthPayload {
  symbol: string;
  side: "BUY" | "SELL";
  qty: number;
  orderType: "MARKET" | "LIMIT" | "SL" | "SL-M" | "TARGET" | "GTC" | "GTD";
  product: "DELIVERY" | "INTRADAY";
  upiId: string;
  demoPinVerified: boolean;
}

export interface VirtualMandatePayload {
  name: string;
  maxAmount: number;
  frequency: "DAILY" | "WEEKLY" | "MONTHLY" | "QUARTERLY" | "YEARLY" | "ONE_TIME";
  upiId: string;
  startDay: number;
  expiryDay: number;
}

export interface SignedSimUpiQrPayload {
  scheme: "SIMUPI";
  pa: string;
  pn: string;
  am?: number;
  tn?: string;
  sig: string; // HMAC-SHA256 simulator signature; external upi:// QRs are rejected
}

/**
 * Validates that a virtual wallet is not frozen by an administrator and enforces daily virtual limits.
 */
export async function assertVirtualWalletActive(
  db: FirebaseFirestore.Firestore,
  userId: string,
  amount: number
): Promise<void> {
  const walletSnap = await db.collection(COLLECTIONS.VIRTUAL_WALLETS).doc(userId).get();
  if (walletSnap.exists && walletSnap.data()?.frozen === true) {
    throw new Error("VIRTUAL_WALLET_FROZEN: Wallet is frozen in simulator admin controls.");
  }
  const limitsSnap = await db.collection(COLLECTIONS.TRANSACTION_LIMITS).doc(userId).get();
  const dailyLimit = limitsSnap.exists ? Number(limitsSnap.data()?.dailyVirtualUpiLimit ?? 100000) : 100000;
  if (amount > dailyLimit) {
    throw new Error(`VIRTUAL_LIMIT_EXCEEDED: Amount exceeds daily virtual limit of ₹${dailyLimit}.`);
  }
}

/**
 * Records an immutable virtual banking audit log entry for every banking, UPI, mandate, or demat action.
 */
export async function writeBankingAuditLog(
  db: FirebaseFirestore.Firestore,
  userId: string,
  action: string,
  metadata: Record<string, unknown>
): Promise<void> {
  await db.collection(COLLECTIONS.BANKING_AUDIT_LOGS).add({
    userId,
    action,
    metadata,
    simulated: true,
    createdAt: new Date().toISOString(),
  });
}
