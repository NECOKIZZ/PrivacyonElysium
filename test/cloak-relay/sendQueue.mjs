import { AsyncLocalStorage } from "node:async_hooks";

// One send at a time from the keeper's wallet. The wallet picks each transaction's nonce from the chain, so two sends
// started together (the relay answering two people at once, or the relay and an auction job) can both pick the same
// nonce, and one of them fails. Found by the mainnet-fork stress run (e2e-gloam/part31-mainnet-stress.mjs, Dec 4, since retired).
//
// inTurn(walletClient) returns the same client with writeContract and sendTransaction queued: each waits for the one
// before it to be accepted by the RPC (not mined), so the queue moves at the RPC's pace and nothing else changes. The
// client's own internals keep calling the unqueued originals, so a queued writeContract never waits on itself.

/**
 * A queue: run(fn) starts fn once every earlier fn has finished, whatever their outcome.
 * A call made from inside a running fn of the same queue runs straight away, in that fn's turn: queueing it behind the
 * fn that is waiting for it would wait forever (the governor upkeep did this once, and every later send stalled).
 */
export function makeQueue() {
  let tail = Promise.resolve();
  const inside = new AsyncLocalStorage();
  return (fn) => {
    if (inside.getStore()) return Promise.resolve().then(fn);
    const run = tail.then(() => inside.run(true, fn), () => inside.run(true, fn));
    tail = run.catch(() => {});
    return run;
  };
}

/** `walletClient` with its sends queued, one at a time. */
export function inTurn(walletClient) {
  const turn = makeQueue();
  return {
    ...walletClient,
    writeContract: (args) => turn(() => walletClient.writeContract(args)),
    sendTransaction: (args) => turn(() => walletClient.sendTransaction(args)),
    deployContract: (args) => turn(() => walletClient.deployContract(args)),
  };
}
