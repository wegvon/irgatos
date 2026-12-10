use super::*;

/// `other_id -> end_user_id`, by endpoint and key, so a turn does not create
/// its end user again and another key or workspace never reuses an id.
/// Cleared when the settings change.
pub(super) type EndUsers = HashMap<(String, String, String), String>;
pub(super) static END_USERS: Mutex<Option<EndUsers>> = Mutex::new(None);

/// A short, one-way tag for the key; the key itself never sits in the cache.
pub(super) fn key_fingerprint(key: &str) -> String {
    Sha256::digest(key.as_bytes())[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(super) fn cache_key(client: &Client, other_id: &str) -> (String, String, String) {
    (
        client.base.to_string(),
        client.key_tag.clone(),
        other_id.to_string(),
    )
}

pub(super) fn cached_end_user(client: &Client, other_id: &str) -> Option<String> {
    END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()?
        .get(&cache_key(client, other_id))
        .cloned()
}

pub(super) fn remember_end_user(client: &Client, other_id: &str, id: &str) {
    END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_with(HashMap::new)
        .insert(cache_key(client, other_id), id.to_string());
}

pub(super) fn forget_end_user(client: &Client, other_id: &str) {
    if let Some(users) = END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_mut()
    {
        users.remove(&cache_key(client, other_id));
    }
}

/// Drops `other_id` under every endpoint and key.
pub(super) fn forget_other_id(other_id: &str) {
    if let Some(users) = END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_mut()
    {
        users.retain(|(_, _, other), _| other != other_id);
    }
}

pub(super) fn forget_end_users() {
    *END_USERS.lock().unwrap_or_else(PoisonError::into_inner) = None;
}

/// MemoryBear no longer knows the end user a cached id points at (it was
/// reset, or the user deleted it).
pub(super) fn missing_end_user(error: &str) -> bool {
    let error = error.to_lowercase();
    error.contains("answered 404")
        || ((error.contains("end_user") || error.contains("end user"))
            && (error.contains("not found")
                || error.contains("not exist")
                || error.contains("invalid")))
}
