//! Carrying edits over from rooms a layout rebase moved away from.
//!
//! Direct Rust port of `editor/webapp/js/filesystem-plugins/cloud-room-move.ts`
//! backed by `yrs::Store`.

use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, ReadTxn, Snapshot, Transact};

/// Encode a `Doc`'s current snapshot as Yjs v1 bytes.
pub fn encode_doc_snapshot_v1(doc: &Doc) -> Vec<u8> {
    let txn = doc.transact();
    txn.snapshot().encode_v1()
}

/// Keys of `root_map_name` that changed (created or deleted) after `snapshot_bytes`
/// was taken.
pub fn keys_changed_since_snapshot(
    doc: &Doc,
    root_map_name: &str,
    snapshot_bytes: &[u8],
) -> Result<Vec<String>, String> {
    let snapshot = Snapshot::decode_v1(snapshot_bytes)
        .map_err(|e| format!("keys_changed_since_snapshot: invalid snapshot: {e:?}"))?;
    let txn = doc.transact();
    Ok(txn
        .store()
        .keys_changed_since_snapshot(root_map_name, &snapshot))
}

/// True when the root map entry `key` in `root_map_name` is still untouched
/// since the move seed (`seed_client`, `seed_clock`): live, created by `seed_client`,
/// and every nested item has `clock < seed_clock`.
pub fn is_untouched_seed_entry(
    doc: &Doc,
    root_map_name: &str,
    key: &str,
    seed_client: u64,
    seed_clock: u32,
) -> bool {
    let txn = doc.transact();
    txn.store()
        .is_untouched_seed_entry(root_map_name, key, seed_client, seed_clock)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{Map, MapPrelim, StateVector, Update, WriteTxn};

    #[test]
    fn snapshot_diff_and_untouched_seed_detection() {
        let doc = Doc::with_client_id(100);
        {
            let mut txn = doc.transact_mut();
            let root = txn.get_or_insert_map("catalog");
            root.insert(&mut txn, "g1", MapPrelim::from([("name", "A")]));
            root.insert(&mut txn, "g2", MapPrelim::from([("name", "B")]));
        }
        let seed_clock = doc.transact().state_vector().get(&100);
        let snap = encode_doc_snapshot_v1(&doc);

        assert!(is_untouched_seed_entry(&doc, "catalog", "g1", 100, seed_clock));
        assert!(is_untouched_seed_entry(&doc, "catalog", "g2", 100, seed_clock));
        assert!(keys_changed_since_snapshot(&doc, "catalog", &snap)
            .unwrap()
            .is_empty());

        // Remote client edits g2 and adds g3
        let peer = Doc::with_client_id(200);
        let initial = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        {
            let mut txn = peer.transact_mut();
            txn.apply_update(Update::decode_v1(&initial).unwrap());
        }
        let delta = {
            let mut txn = peer.transact_mut();
            let root = txn.get_or_insert_map("catalog");
            root.insert(&mut txn, "g3", MapPrelim::from([("name", "C")]));
            root.remove(&mut txn, "g2");
            txn.encode_update_v1()
        };
        {
            let mut txn = doc.transact_mut();
            txn.apply_update(Update::decode_v1(&delta).unwrap());
        }

        let changed = keys_changed_since_snapshot(&doc, "catalog", &snap).unwrap();
        assert_eq!(changed, vec!["g2".to_string(), "g3".to_string()]);
        assert!(is_untouched_seed_entry(&doc, "catalog", "g1", 100, seed_clock));
        assert!(!is_untouched_seed_entry(&doc, "catalog", "g2", 100, seed_clock));
        assert!(!is_untouched_seed_entry(&doc, "catalog", "g3", 100, seed_clock));
    }
}
