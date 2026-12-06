//! HTTP server of the FileDeck agent: routes, bearer authentication and metrics.
//!
//! The wire protocol is the one of the TypeScript agent, byte for byte where a client can see it.

mod account_lookup;
mod auth;
mod cleanup;
mod cleanup_auth;
#[cfg(test)]
mod coverage_tests;
mod files;
mod groups;
mod info;
mod jobs;
mod locks;
mod metrics;
mod size_routes;
mod sizes;
mod state;
mod status;
mod watching;

use axum::Router;
use axum::http::{StatusCode, header};
use axum::middleware::from_fn_with_state;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};

pub use auth::{bearer_matches, is_open_probe};
pub use state::{AppState, Ready};
pub use watching::Watching;

/// The JSON body of a refused request, as the TypeScript agent sends it.
pub(crate) fn json_error(status: StatusCode, message: &str) -> Response {
    let body = serde_json::json!({ "error": message }).to_string();
    (status, [(header::CONTENT_TYPE, "application/json")], body).into_response()
}

/// An unknown route: the plain text that the TypeScript agent's web framework sends.
async fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "text/plain; charset=UTF-8")],
        "404 Not Found",
    )
        .into_response()
}

/// The router of the agent. Bearer authentication wraps every route, the fallback too.
pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(info::healthz))
        .route("/metrics", get(metrics::metrics))
        .route("/api/info", get(info::info))
        .route("/api/du", get(size_routes::du))
        .route("/api/cleanup/recent", get(cleanup::recent))
        .route("/api/groups", get(groups::groups))
        .route("/api/node-status", get(status::node_status))
        .route("/api/v1/changes", get(status::changes))
        .route("/api/events", get(status::live_events))
        .route("/api/auth/lookup", post(account_lookup::lookup))
        .route("/api/jobs/size", post(size_routes::size_job))
        .route("/api/jobs", get(size_routes::jobs_list))
        .route(
            "/api/jobs/{id}",
            get(size_routes::job_get).delete(size_routes::job_dismiss),
        )
        .route("/api/jobs/{id}/cancel", post(size_routes::job_cancel))
        .merge(files::routes())
        .fallback(not_found)
        .layer(from_fn_with_state(state.clone(), auth::require_bearer))
        .with_state(state)
}
