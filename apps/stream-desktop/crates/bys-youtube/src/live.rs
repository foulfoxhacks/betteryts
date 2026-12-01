//! HTTPS calls (feature `net`): only to Google's OAuth and YouTube Data API hosts.

use crate::{DeviceCode, Poll};
use std::time::Duration;

const MAX_BODY: u64 = 2 * 1024 * 1024;

fn agent() -> ureq::Agent {
    ureq::Agent::new_with_config(
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(15)))
            .build(),
    )
}

fn read(mut r: ureq::http::Response<ureq::Body>) -> Result<(u16, String), String> {
    let status = r.status().as_u16();
    Ok((status, r.body_mut().with_config().limit(MAX_BODY).read_to_string().map_err(|e| e.to_string())?))
}

fn post_form(url: &str, body: &str) -> Result<(u16, String), String> {
    read(
        agent()
            .post(url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .send(body)
            .map_err(|e| e.to_string())?,
    )
}

/// GET a Data API URL with the access token: (status, body).
pub fn get(url: &str, access_token: &str) -> Result<(u16, String), String> {
    read(
        agent()
            .get(url)
            .header("Authorization", &format!("Bearer {access_token}"))
            .call()
            .map_err(|e| e.to_string())?,
    )
}

pub fn device_start(client_id: &str) -> Result<DeviceCode, String> {
    let (_, body) = post_form(crate::DEVICE_URL, &crate::device_request(client_id))?;
    crate::parse_device(&body)
}

pub fn device_poll(client_id: &str, secret: &str, device_code: &str) -> Poll {
    match post_form(crate::TOKEN_URL, &crate::token_request(client_id, secret, device_code)) {
        Ok((status, body)) => crate::parse_poll(status, &body),
        Err(e) => Poll::Failed(e),
    }
}

pub fn refresh(client_id: &str, secret: &str, refresh_token: &str) -> Poll {
    match post_form(crate::TOKEN_URL, &crate::refresh_request(client_id, secret, refresh_token)) {
        Ok((status, body)) => crate::parse_poll(status, &body),
        Err(e) => Poll::Failed(e),
    }
}
