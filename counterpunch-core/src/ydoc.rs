//! Cloud room `yrs` snapshot hydration support (`ydoc` feature).

use crate::error::{CoreError, CoreResult};
use yrs::{updates::decoder::Decode, Doc, ReadTxn, Transact, Update};

/// Apply one or more binary Yjs updates into a fresh `yrs::Doc`.
pub fn hydrate_ydoc_from_updates(updates: &[&[u8]]) -> CoreResult<Doc> {
    let doc = Doc::new();
    let mut txn = doc.transact_mut();
    for raw in updates {
        let update = Update::decode_v1(raw)
            .map_err(|e| CoreError::Hydration(format!("Failed to decode Yjs update: {e}")))?;
        txn.apply_update(update);
    }
    drop(txn);
    Ok(doc)
}

/// Encode the full state of a `yrs::Doc` as a v1 binary update.
pub fn encode_ydoc_state(doc: &Doc) -> Vec<u8> {
    let txn = doc.transact();
    txn.encode_state_as_update_v1(&yrs::StateVector::default())
}
