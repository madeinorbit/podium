CREATE TABLE "account_machine_sends" (
	"account_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"sent_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "account_machine_sends_pk" PRIMARY KEY("workspace_id","account_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" text COLLATE "C",
	"provider" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"credential" text COLLATE "C" NOT NULL,
	"identity" text COLLATE "C" DEFAULT '' NOT NULL,
	"scope" text COLLATE "C" DEFAULT 'role' NOT NULL,
	"created_at" bigint NOT NULL,
	"owner_user_id" text COLLATE "C",
	"ref" text COLLATE "C",
	"account_key" text COLLATE "C",
	"shared_with" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "accounts_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "agent_profiles" (
	"id" text COLLATE "C",
	"name" text COLLATE "C" NOT NULL,
	"description" text COLLATE "C" DEFAULT '' NOT NULL,
	"candidates_json" json DEFAULT '[]' NOT NULL,
	"machine_id" text COLLATE "C",
	"instructions" text COLLATE "C" DEFAULT '' NOT NULL,
	"created_by" text COLLATE "C",
	"updated_by" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "agent_profiles_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "agent_profiles_name_unique" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
CREATE TABLE "applied_mutations" (
	"mutation_id" text COLLATE "C",
	"proc" text COLLATE "C" NOT NULL,
	"result" text COLLATE "C" NOT NULL,
	"applied_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "applied_mutations_pk" PRIMARY KEY("workspace_id","mutation_id")
);
--> statement-breakpoint
CREATE TABLE "approval_requests" (
	"id" text COLLATE "C",
	"machine_id" text COLLATE "C" NOT NULL,
	"session_id" text COLLATE "C" NOT NULL,
	"issue_id" text COLLATE "C",
	"op_json" json NOT NULL,
	"status" text COLLATE "C" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"actor" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"decided_at" timestamp(3) with time zone,
	"result_text" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "approval_requests_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "approval_requests_check_4" CHECK (status IN ('pending','denied','executing','succeeded','failed'))
);
--> statement-breakpoint
CREATE TABLE "artifact_uploads" (
	"issue_id" text COLLATE "C",
	"upload_id" text COLLATE "C",
	"begin_json" json NOT NULL,
	"received_json" json NOT NULL,
	"created_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "artifact_uploads_pk" PRIMARY KEY("workspace_id","issue_id","upload_id")
);
--> statement-breakpoint
CREATE TABLE "automation_runs" (
	"id" text COLLATE "C",
	"actor" text COLLATE "C" DEFAULT 'system:automation-migration' NOT NULL,
	"on_behalf_of" text COLLATE "C" NOT NULL,
	"automation_id" text COLLATE "C" NOT NULL,
	"fired_at" timestamp(3) with time zone NOT NULL,
	"session_id" text COLLATE "C",
	"outcome" text COLLATE "C" NOT NULL,
	"detail" text COLLATE "C",
	"deleted_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "automation_runs_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "automation_runs_check_20" CHECK (outcome IN ('spawned','missed','skipped_overlap','error'))
);
--> statement-breakpoint
CREATE TABLE "automations" (
	"id" text COLLATE "C",
	"owner_user_id" text COLLATE "C" NOT NULL,
	"created_by_actor" text COLLATE "C" NOT NULL,
	"created_by_on_behalf_of" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"repo_path" text COLLATE "C",
	"schedule_kind" text COLLATE "C" DEFAULT 'cron' NOT NULL,
	"cron" text COLLATE "C" NOT NULL,
	"run_at" timestamp(3) with time zone,
	"target_session_id" text COLLATE "C",
	"agent_kind" text COLLATE "C" NOT NULL,
	"model" text COLLATE "C" DEFAULT 'auto' NOT NULL,
	"effort" text COLLATE "C" DEFAULT 'auto' NOT NULL,
	"prompt" text COLLATE "C" NOT NULL,
	"next_run_at" timestamp(3) with time zone,
	"last_run_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone NOT NULL,
	"session_mode" text COLLATE "C" DEFAULT 'fresh' NOT NULL,
	"deleted_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "automations_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "automations_session_mode" CHECK (session_mode IN ('fresh', 'resume'))
);
--> statement-breakpoint
CREATE TABLE "blob_deletions" (
	"workspace_id" text COLLATE "C",
	"key" text COLLATE "C",
	"is_prefix" boolean,
	"requested_at" bigint NOT NULL,
	"due_at" bigint NOT NULL,
	CONSTRAINT "blob_deletions_pk" PRIMARY KEY("workspace_id","key","is_prefix")
);
--> statement-breakpoint
CREATE TABLE "carried_sign_ins" (
	"old_token_hash" text COLLATE "C",
	"device_sign_in_id" text COLLATE "C" NOT NULL,
	"sealed" text COLLATE "C" NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"member_id" text COLLATE "C" NOT NULL,
	"old_label" text COLLATE "C" NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "carried_sign_ins_pk" PRIMARY KEY("workspace_id","old_token_hash")
);
--> statement-breakpoint
CREATE TABLE "changes" (
	"workspace_id" text COLLATE "C",
	"seq" bigint,
	"entity" text COLLATE "C" NOT NULL,
	"entity_id" text COLLATE "C" NOT NULL,
	"op" text COLLATE "C" NOT NULL,
	"payload" json,
	"event_time" bigint NOT NULL,
	"origin_id" text COLLATE "C",
	"causation_id" text COLLATE "C",
	"mutation_id" text COLLATE "C",
	CONSTRAINT "changes_pkey" PRIMARY KEY("workspace_id","seq")
);
--> statement-breakpoint
CREATE TABLE "chatgpt_sign_in_attempts" (
	"workspace_id" text COLLATE "C",
	"id" text COLLATE "C",
	"owner_user_id" text COLLATE "C" NOT NULL,
	"label" text COLLATE "C",
	"state_hash" text COLLATE "C" NOT NULL,
	"redirect_uri" text COLLATE "C" NOT NULL,
	"returning_json" json,
	"sealed_ciphertext" bytea,
	"sealed_nonce" bytea,
	"sealed_key_id" text COLLATE "C",
	"phase" text COLLATE "C" NOT NULL,
	"claimed_at" bigint,
	"outcome_json" json,
	"listener_end" text COLLATE "C",
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"delete_at" bigint NOT NULL,
	CONSTRAINT "chatgpt_sign_in_attempts_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "chatgpt_sign_in_attempts_phase" CHECK (phase IN ('waiting', 'completing', 'done'))
);
--> statement-breakpoint
CREATE TABLE "checkout_lost" (
	"user_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"path" text COLLATE "C",
	"root" boolean DEFAULT false NOT NULL,
	"lost_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "checkout_lost_pk" PRIMARY KEY("workspace_id","user_id","machine_id","path")
);
--> statement-breakpoint
CREATE TABLE "checkout_reach" (
	"user_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"reach" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "checkout_reach_pk" PRIMARY KEY("workspace_id","user_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "checkouts" (
	"machine_id" text COLLATE "C",
	"path" text COLLATE "C",
	"root" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"repo_id" text COLLATE "C",
	"branch" text COLLATE "C",
	"origin_url" text COLLATE "C",
	"locked" boolean DEFAULT false NOT NULL,
	"prunable" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"removed_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "checkouts_pk" PRIMARY KEY("workspace_id","machine_id","path")
);
--> statement-breakpoint
CREATE TABLE "client_sessions" (
	"token_hash" text COLLATE "C",
	"user_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"label" text COLLATE "C" DEFAULT 'login' NOT NULL,
	"session_id" text COLLATE "C",
	"device_id" text COLLATE "C",
	"device_name" text COLLATE "C",
	"platform" text COLLATE "C",
	"last_seen_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "client_sessions_pk" PRIMARY KEY("workspace_id","token_hash")
);
--> statement-breakpoint
CREATE TABLE "cloud_machines" (
	"workspace_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"runtime_ref" text COLLATE "C",
	"size" text COLLATE "C" NOT NULL,
	"power_desired" text COLLATE "C" NOT NULL,
	"power_observed" text COLLATE "C" NOT NULL,
	"generation" bigint NOT NULL,
	"operation_ref" text COLLATE "C",
	"operation_kind" text COLLATE "C",
	"observed_at" timestamp(3) with time zone NOT NULL,
	"failure_code" text COLLATE "C",
	"failure_reason" text COLLATE "C",
	"sleep_after_minutes" bigint DEFAULT 30 NOT NULL,
	"created_by_user_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "cloud_machines_pk" PRIMARY KEY("workspace_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "concertmaster_entries" (
	"id" text COLLATE "C",
	"session_id" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"body" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"artifacts_json" json,
	"sender_user_id" text COLLATE "C",
	"attachments_json" json,
	"number" bigint,
	"ask_kind" text COLLATE "C",
	"detail" text COLLATE "C",
	"options_json" json,
	"status" text COLLATE "C",
	"answer" text COLLATE "C",
	"settled_at" timestamp(3) with time zone,
	"settled_by" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "concertmaster_entries_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "conversation_identities" (
	"podium_id" text COLLATE "C",
	"parent_podium_id" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "conversation_identities_pk" PRIMARY KEY("workspace_id","podium_id")
);
--> statement-breakpoint
CREATE TABLE "conversation_segment_incarnations" (
	"machine_id" text COLLATE "C",
	"native_id" text COLLATE "C",
	"sequence" bigint,
	"device" text COLLATE "C" NOT NULL,
	"inode" text COLLATE "C" NOT NULL,
	"mirrored_bytes" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"retired_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "conversation_segment_incarnations_pk" PRIMARY KEY("workspace_id","machine_id","native_id","sequence")
);
--> statement-breakpoint
CREATE TABLE "conversation_segments" (
	"machine_id" text COLLATE "C",
	"native_id" text COLLATE "C",
	"provider_id" text COLLATE "C" NOT NULL,
	"podium_id" text COLLATE "C" NOT NULL,
	"path" text COLLATE "C",
	"seq_in_conv" bigint NOT NULL,
	"linked_by" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"mirrored_bytes" bigint DEFAULT 0 NOT NULL,
	"mirrored_at" timestamp(3) with time zone,
	"indexed_bytes" bigint DEFAULT 0 NOT NULL,
	"reported_bytes" bigint,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "conversation_segments_pk" PRIMARY KEY("workspace_id","machine_id","native_id")
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" text COLLATE "C",
	"agent_kind" text COLLATE "C" NOT NULL,
	"provider_id" text COLLATE "C" NOT NULL,
	"title" text COLLATE "C",
	"name" text COLLATE "C",
	"summary" text COLLATE "C",
	"project_path" text COLLATE "C",
	"resume_kind" text COLLATE "C",
	"resume_value" text COLLATE "C",
	"created_at" timestamp(3) with time zone,
	"updated_at" timestamp(3) with time zone,
	"message_count" bigint,
	"report_epoch" bigint DEFAULT 0 NOT NULL,
	"machine_id" text COLLATE "C" NOT NULL,
	"parent_conversation_id" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "conversations_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "counted_limits" (
	"scope" text,
	"key" text,
	"window_start" bigint NOT NULL,
	"count" bigint NOT NULL,
	"locked_until" bigint NOT NULL,
	"due" bigint,
	CONSTRAINT "counted_limits_pkey" PRIMARY KEY("scope","key")
);
--> statement-breakpoint
CREATE TABLE "credential_machines" (
	"credential_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"allowed_by" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "credential_machines_pk" PRIMARY KEY("workspace_id","credential_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "credential_placements" (
	"credential_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"kind" text COLLATE "C",
	"home_id" text COLLATE "C",
	"state" text COLLATE "C" DEFAULT 'present' NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"removed_at" timestamp(3) with time zone,
	"removal_seq" bigint DEFAULT 0 NOT NULL,
	"removal_reason" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "credential_placements_pk" PRIMARY KEY("workspace_id","credential_id","machine_id","kind"),
	CONSTRAINT "credential_placements_kind" CHECK (kind IN ('home', 'propagated-file')),
	CONSTRAINT "credential_placements_state" CHECK (state IN ('present', 'removal-pending', 'removal-failed', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "credential_secrets" (
	"credential_id" text COLLATE "C",
	"version" bigint,
	"ciphertext" text COLLATE "C" NOT NULL,
	"nonce" text COLLATE "C" NOT NULL,
	"key_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "credential_secrets_pk" PRIMARY KEY("workspace_id","credential_id","version")
);
--> statement-breakpoint
CREATE TABLE "credential_sign_in_attempts" (
	"workspace_id" text COLLATE "C",
	"id" text COLLATE "C",
	"credential_id" text COLLATE "C" NOT NULL,
	"renews" boolean NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"machine_id" text COLLATE "C" NOT NULL,
	"credential_type" text COLLATE "C" NOT NULL,
	"harness" text COLLATE "C" NOT NULL,
	"label" text COLLATE "C",
	"home_id" text COLLATE "C",
	"home_created" boolean,
	"session_id" text COLLATE "C",
	"exit_code" bigint,
	"state" text COLLATE "C" NOT NULL,
	"reason" text COLLATE "C",
	"outcome_json" json,
	"expires_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"ended_at" bigint,
	CONSTRAINT "credential_sign_in_attempts_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "credential_sign_in_attempts_state" CHECK (state IN ('ensuring-home', 'waiting-for-person', 'waiting-for-login-report', 'succeeded', 'failed', 'expired', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "credentials" (
	"id" text COLLATE "C",
	"owner_user_id" text COLLATE "C" NOT NULL,
	"label" text COLLATE "C" NOT NULL,
	"type" text COLLATE "C" NOT NULL,
	"identity" json DEFAULT '{}' NOT NULL,
	"identity_fingerprint" text COLLATE "C",
	"status" text COLLATE "C" DEFAULT 'ok' NOT NULL,
	"status_reason" text COLLATE "C",
	"expires_at" timestamp(3) with time zone,
	"verified_at" timestamp(3) with time zone,
	"limit_reached_until" timestamp(3) with time zone,
	"legacy_id" text COLLATE "C",
	"legacy_key" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "credentials_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "credentials_status" CHECK (status IN ('ok', 'attention', 'revoked'))
);
--> statement-breakpoint
CREATE TABLE "effects" (
	"id" text COLLATE "C",
	"kind" text COLLATE "C" NOT NULL,
	"target_kind" text COLLATE "C" NOT NULL,
	"target_id" text COLLATE "C" NOT NULL,
	"input_json" json NOT NULL,
	"result_json" json,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"status" text COLLATE "C" NOT NULL,
	"error_code" text COLLATE "C",
	"error_message" text COLLATE "C",
	"deadline_at" bigint,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"stage" text COLLATE "C",
	"decision" text COLLATE "C",
	"deciders" text COLLATE "C",
	"decided_by" text COLLATE "C",
	"started_at" bigint,
	"finished_at" bigint,
	"created_by" text COLLATE "C",
	"actor" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"deleted_at" bigint,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "effects_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "git_ref_tips" (
	"machine_id" text COLLATE "C",
	"repo_path" text COLLATE "C",
	"ref" text COLLATE "C",
	"tip" text COLLATE "C" NOT NULL,
	"updated_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "git_ref_tips_pk" PRIMARY KEY("workspace_id","machine_id","repo_path","ref")
);
--> statement-breakpoint
CREATE TABLE "git_watch_lists" (
	"machine_id" text COLLATE "C",
	"revision" bigint NOT NULL,
	"refs" text COLLATE "C" NOT NULL,
	"updated_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "git_watch_lists_pk" PRIMARY KEY("workspace_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "grant_audiences" (
	"resource_kind" text COLLATE "C",
	"resource_id" text COLLATE "C",
	"grantee" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "grant_audiences_pk" PRIMARY KEY("workspace_id","resource_kind","resource_id","grantee")
);
--> statement-breakpoint
CREATE TABLE "grants" (
	"resource_kind" text COLLATE "C",
	"resource_id" text COLLATE "C",
	"grantee" text COLLATE "C",
	"verb" text COLLATE "C",
	"custody" boolean DEFAULT false NOT NULL,
	"owner" text COLLATE "C" NOT NULL,
	"visibility" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"actor_kind" text COLLATE "C" NOT NULL,
	"actor_id" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "grants_pk" PRIMARY KEY("workspace_id","resource_kind","resource_id","grantee","verb")
);
--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity_invitation" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"member_id" text NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"email" text,
	"expires_at" timestamp NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp NOT NULL,
	"consumed_at" timestamp,
	"revoked_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "identity_membership" (
	"workspace_id" text,
	"member_id" text,
	"account_id" text,
	"role" text NOT NULL,
	"status" text NOT NULL,
	"version" integer NOT NULL,
	"authorization_version" integer DEFAULT 0 NOT NULL,
	"invited_email" text,
	"created_by" text,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL,
	"support_expires_at" timestamp,
	"support_granted_by" text,
	"support_reason" text,
	"support_ended_at" timestamp,
	CONSTRAINT "identity_membership_pkey" PRIMARY KEY("workspace_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "identity_membership_event" (
	"workspace_id" text,
	"version" integer,
	"member_id" text NOT NULL,
	"account_id" text,
	"role" text NOT NULL,
	"status" text NOT NULL,
	"authorization_version" integer NOT NULL,
	"invited_email" text,
	"created_by" text,
	CONSTRAINT "identity_membership_event_pkey" PRIMARY KEY("workspace_id","version")
);
--> statement-breakpoint
CREATE TABLE "identity_one_time_code" (
	"id" text PRIMARY KEY,
	"purpose" text NOT NULL,
	"account_id" text,
	"code_hash" text UNIQUE,
	"receiver_challenge" text,
	"claim_id" text UNIQUE,
	"approval" text DEFAULT 'none' NOT NULL,
	"source_sign_in_id" text,
	"device" text,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"consumed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "rate_limit" (
	"id" text PRIMARY KEY,
	"key" text NOT NULL UNIQUE,
	"count" integer NOT NULL,
	"last_request" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"active_organization_id" text,
	"device_kind" text DEFAULT 'browser' NOT NULL,
	"device_name" text,
	"device_id" text,
	"platform" text,
	"last_seen_at" timestamp,
	"fixed_expiry" boolean DEFAULT false NOT NULL,
	"authenticated_at" timestamp,
	"source_sign_in_id" text
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity_workspace_revision" (
	"workspace_id" text PRIMARY KEY,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "install_vault_key" (
	"id" bigint,
	"key_id" text COLLATE "C" NOT NULL,
	"wrapped_data_key" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "install_vault_key_pk" PRIMARY KEY("id"),
	CONSTRAINT "install_vault_key_one_row" CHECK (id = 1)
);
--> statement-breakpoint
CREATE TABLE "issue_comments" (
	"id" text COLLATE "C",
	"issue_id" text COLLATE "C" NOT NULL,
	"author" text COLLATE "C" NOT NULL,
	"body" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"actor" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"edited_at" timestamp(3) with time zone,
	"edited_by" text COLLATE "C",
	"edited_on_behalf_of" text COLLATE "C",
	"mentions" json,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_comments_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "issue_deps" (
	"from_id" text COLLATE "C",
	"to_id" text COLLATE "C",
	"type" text COLLATE "C" DEFAULT 'blocked-by',
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_deps_pk" PRIMARY KEY("workspace_id","from_id","to_id","type"),
	CONSTRAINT "issue_deps_type" CHECK (type IN ('blocked-by', 'related', 'discovered-from', 'supersedes', 'duplicates'))
);
--> statement-breakpoint
CREATE TABLE "issue_git_states" (
	"issue_id" text COLLATE "C",
	"facts_json" json NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_git_states_pk" PRIMARY KEY("workspace_id","issue_id")
);
--> statement-breakpoint
CREATE TABLE "issue_labels" (
	"issue_id" text COLLATE "C",
	"label_id" bigint,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_labels_pk" PRIMARY KEY("workspace_id","issue_id","label_id")
);
--> statement-breakpoint
CREATE TABLE "issue_message_user_state" (
	"user_id" text COLLATE "C",
	"issue_message_id" text COLLATE "C",
	"read_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_message_user_state_pk" PRIMARY KEY("workspace_id","user_id","issue_message_id")
);
--> statement-breakpoint
CREATE TABLE "issue_messages" (
	"id" text COLLATE "C",
	"issue_id" text COLLATE "C" NOT NULL,
	"from_author" text COLLATE "C" NOT NULL,
	"body" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"actor" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"status" text COLLATE "C" DEFAULT 'unread' NOT NULL,
	"claimed_by" text COLLATE "C",
	"claimed_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_messages_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "issue_panel_artifacts" (
	"id" text COLLATE "C",
	"issue_id" text COLLATE "C" NOT NULL,
	"position" bigint NOT NULL,
	"path" text COLLATE "C" NOT NULL,
	"value" json NOT NULL,
	"artifact_id" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_panel_artifacts_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "issue_panel_deferred" (
	"id" text COLLATE "C",
	"issue_id" text COLLATE "C" NOT NULL,
	"position" bigint NOT NULL,
	"text" text COLLATE "C" NOT NULL,
	"added_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_panel_deferred_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "issue_panel_states" (
	"id" text COLLATE "C",
	"text" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_panel_states_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "issue_panel_todos" (
	"id" text COLLATE "C",
	"issue_id" text COLLATE "C" NOT NULL,
	"position" bigint NOT NULL,
	"text" text COLLATE "C" NOT NULL,
	"done" boolean NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_panel_todos_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "issue_ref_letters" (
	"issue_id" text COLLATE "C",
	"next_index" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_ref_letters_pk" PRIMARY KEY("workspace_id","issue_id")
);
--> statement-breakpoint
CREATE TABLE "issue_text_revisions" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "issue_text_revisions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"issue_id" text COLLATE "C" NOT NULL,
	"field" text COLLATE "C" NOT NULL,
	"body" text COLLATE "C" NOT NULL,
	"source" text COLLATE "C" NOT NULL,
	"restored_from" bigint,
	"issue_revision" bigint,
	"actor" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C" NOT NULL,
	CONSTRAINT "issue_text_revisions_workspace_id_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "issue_text_revisions_field" CHECK (field IN ('description', 'brief')),
	CONSTRAINT "issue_text_revisions_source" CHECK (source IN ('create', 'baseline', 'edit', 'restore'))
);
--> statement-breakpoint
CREATE TABLE "issue_user_state" (
	"user_id" text COLLATE "C",
	"issue_id" text COLLATE "C",
	"read_at" timestamp(3) with time zone,
	"tucked_at" timestamp(3) with time zone,
	"joined_at" timestamp(3) with time zone,
	"joined_via" text COLLATE "C",
	"assigned_at" timestamp(3) with time zone,
	"assigned_by" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issue_user_state_pk" PRIMARY KEY("workspace_id","user_id","issue_id")
);
--> statement-breakpoint
CREATE TABLE "issues" (
	"id" text COLLATE "C",
	"owner_user_id" text COLLATE "C" NOT NULL,
	"visibility" text COLLATE "C" DEFAULT 'personal' NOT NULL,
	"created_by_actor" text COLLATE "C" NOT NULL,
	"created_by_on_behalf_of" text COLLATE "C",
	"repo_path" text COLLATE "C" NOT NULL,
	"repo_id" text COLLATE "C",
	"seq" bigint NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"description" text COLLATE "C" DEFAULT '' NOT NULL,
	"brief" text COLLATE "C",
	"stage" text COLLATE "C" NOT NULL,
	"worktree_path" text COLLATE "C",
	"worktree_pending_since" timestamp(3) with time zone,
	"branch" text COLLATE "C",
	"parent_branch" text COLLATE "C" DEFAULT 'main' NOT NULL,
	"default_agent" text COLLATE "C" NOT NULL,
	"default_model" text COLLATE "C" DEFAULT 'auto' NOT NULL,
	"default_effort" text COLLATE "C" DEFAULT 'auto' NOT NULL,
	"machine_id" text COLLATE "C",
	"agent_profile_id" text COLLATE "C",
	"linear_id" text COLLATE "C",
	"linear_identifier" text COLLATE "C",
	"linear_url" text COLLATE "C",
	"suggested_stage" text COLLATE "C",
	"suggested_reason" text COLLATE "C",
	"blocked_by" json DEFAULT '[]' NOT NULL,
	"dependency_note" text COLLATE "C",
	"pr_url" text COLLATE "C",
	"priority" bigint DEFAULT 2 NOT NULL,
	"type" text COLLATE "C" DEFAULT 'task' NOT NULL,
	"assignee" text COLLATE "C",
	"parent_id" text COLLATE "C",
	"acceptance" text COLLATE "C",
	"due_at" timestamp(3) with time zone,
	"defer_until" text COLLATE "C",
	"closed_reason" text COLLATE "C",
	"closed_at" timestamp(3) with time zone,
	"closed_by_user_id" text COLLATE "C",
	"landed_at" timestamp(3) with time zone,
	"landed_sha" text COLLATE "C",
	"superseded_by" text COLLATE "C",
	"duplicate_of" text COLLATE "C",
	"sort_key" text COLLATE "C",
	"estimate_min" bigint,
	"needs_human" boolean DEFAULT false NOT NULL,
	"human_question" text COLLATE "C",
	"human_question_options" json,
	"human_question_asked_by" text COLLATE "C",
	"human_question_asked_at" timestamp(3) with time zone,
	"human_question_attribution" json,
	"created_at" timestamp(3) with time zone NOT NULL,
	"actor" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"updated_at" timestamp(3) with time zone NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"origin" text COLLATE "C" DEFAULT 'human' NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"audience" text COLLATE "C" DEFAULT 'human' NOT NULL,
	"deleted_at" timestamp(3) with time zone,
	"revision" bigint DEFAULT 1 NOT NULL,
	"coordinator_session_id" text COLLATE "C",
	"started_by_session" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "issues_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "issues_check_1" CHECK (stage IN ('proposed', 'backlog', 'planning', 'in_progress', 'review', 'done')),
	CONSTRAINT "issues_check_2" CHECK (priority BETWEEN 0 AND 4),
	CONSTRAINT "issues_check_3" CHECK (type IN ('task', 'phase', 'decision'))
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"workspace_id" text COLLATE "C",
	"kind" text COLLATE "C",
	"job_key" text COLLATE "C",
	"lane" text COLLATE "C" DEFAULT 'worker' NOT NULL,
	"due_at" bigint,
	"holder" text COLLATE "C",
	"hold_until" bigint,
	"pending_due_at" bigint,
	"revision" bigint DEFAULT 0 NOT NULL,
	"attempt" bigint DEFAULT 0 NOT NULL,
	"payload_json" json,
	"last_error" text COLLATE "C",
	"parked_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "jobs_pk" PRIMARY KEY("workspace_id","kind","job_key")
);
--> statement-breakpoint
CREATE TABLE "labels" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "labels_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text COLLATE "C" NOT NULL,
	"color" text COLLATE "C",
	"description" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C" NOT NULL,
	CONSTRAINT "labels_workspace_id_id_unique" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "lock_waiters" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "lock_waiters_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"repo_id" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"session_id" text COLLATE "C" NOT NULL,
	"issue_id" text COLLATE "C",
	"label" text COLLATE "C" NOT NULL,
	"ttl_seconds" bigint DEFAULT 120 NOT NULL,
	"note" text COLLATE "C",
	"enqueued_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C" NOT NULL,
	CONSTRAINT "lock_waiters_workspace_id_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "lock_waiters_workspace_id_repo_id_name_session_id_unique" UNIQUE("workspace_id","repo_id","name","session_id")
);
--> statement-breakpoint
CREATE TABLE "locks" (
	"repo_id" text COLLATE "C",
	"name" text COLLATE "C",
	"holder_session_id" text COLLATE "C",
	"holder_issue_id" text COLLATE "C",
	"holder_label" text COLLATE "C" NOT NULL,
	"note" text COLLATE "C",
	"acquired_at" timestamp(3) with time zone NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "locks_pk" PRIMARY KEY("workspace_id","repo_id","name")
);
--> statement-breakpoint
CREATE TABLE "machine_command_files" (
	"command_id" text COLLATE "C",
	"name" text COLLATE "C",
	"size" bigint NOT NULL,
	"sha256" text COLLATE "C",
	"parts" bigint,
	"chunk_bytes" bigint,
	"generation" bigint DEFAULT 0 NOT NULL,
	"part_digests" json DEFAULT '[]' NOT NULL,
	"storage_key" text COLLATE "C" NOT NULL,
	"created_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_command_files_pk" PRIMARY KEY("workspace_id","command_id","name")
);
--> statement-breakpoint
CREATE TABLE "machine_command_heads" (
	"machine_id" text COLLATE "C",
	"epoch" bigint DEFAULT 0 NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"offered" bigint DEFAULT 0 NOT NULL,
	"received" bigint DEFAULT 0 NOT NULL,
	"database_id" text COLLATE "C",
	"updated_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_command_heads_pk" PRIMARY KEY("workspace_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "machine_commands" (
	"id" text COLLATE "C",
	"machine_id" text COLLATE "C" NOT NULL,
	"seq" bigint NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"partition_key" text COLLATE "C" NOT NULL,
	"body_json" json NOT NULL,
	"on_behalf_of" text COLLATE "C",
	"start_by" bigint,
	"run_if_json" json,
	"state" text COLLATE "C" NOT NULL,
	"reason" text COLLATE "C",
	"result_json" json,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"files_closed" boolean DEFAULT false NOT NULL,
	"after_seq" bigint,
	"epoch" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"sent_at" bigint,
	"ended_at" bigint,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_commands_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "machine_links" (
	"machine_id" text COLLATE "C",
	"holder" text COLLATE "C" NOT NULL,
	"address" text COLLATE "C" NOT NULL,
	"attached_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_links_pk" PRIMARY KEY("workspace_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "machine_moves" (
	"workspace_id" text COLLATE "C",
	"id" text COLLATE "C",
	"session_id" text COLLATE "C" NOT NULL,
	"source_machine_id" text COLLATE "C" NOT NULL,
	"target_machine_id" text COLLATE "C" NOT NULL,
	"step" text COLLATE "C" NOT NULL,
	"round" bigint NOT NULL,
	"outcome" text COLLATE "C",
	"reason" text COLLATE "C",
	"requested_by" text COLLATE "C" NOT NULL,
	"accountable_member" text COLLATE "C" NOT NULL,
	"effect_id" text COLLATE "C" NOT NULL,
	"source_repo_path" text COLLATE "C" NOT NULL,
	"target_repo_path" text COLLATE "C",
	"target_cwd" text COLLATE "C",
	"source_abort" text COLLATE "C",
	"target_abort" text COLLATE "C",
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "machine_moves_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "machine_nudges" (
	"machine_id" text COLLATE "C",
	"topic" text COLLATE "C",
	"version" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_nudges_pk" PRIMARY KEY("workspace_id","machine_id","topic")
);
--> statement-breakpoint
CREATE TABLE "machine_pairing_codes" (
	"workspace_id" text COLLATE "C",
	"code_hash" text COLLATE "C",
	"grant_json" json NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "machine_pairing_codes_pk" PRIMARY KEY("workspace_id","code_hash")
);
--> statement-breakpoint
CREATE TABLE "machine_quota_readings" (
	"workspace_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"body" json NOT NULL,
	"reported_at" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "machine_quota_readings_pk" PRIMARY KEY("workspace_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "machine_report_heads" (
	"machine_id" text COLLATE "C",
	"database_id" text COLLATE "C",
	"epoch" bigint DEFAULT 0 NOT NULL,
	"saved_through" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_report_heads_pk" PRIMARY KEY("workspace_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "machine_reports_parked" (
	"machine_id" text COLLATE "C",
	"epoch" bigint,
	"seq" bigint,
	"kind" text COLLATE "C" NOT NULL,
	"body" text COLLATE "C" NOT NULL,
	"error" text COLLATE "C" NOT NULL,
	"parked_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_reports_parked_pk" PRIMARY KEY("workspace_id","machine_id","epoch","seq")
);
--> statement-breakpoint
CREATE TABLE "machine_setting_state" (
	"machine_id" text COLLATE "C",
	"scope" text COLLATE "C",
	"scope_id" text COLLATE "C",
	"key" text COLLATE "C",
	"sent_revision" bigint DEFAULT 0 NOT NULL,
	"observed_revision" bigint DEFAULT 0 NOT NULL,
	"outcome" text COLLATE "C",
	"reason" text COLLATE "C",
	"observed_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_setting_state_pk" PRIMARY KEY("workspace_id","machine_id","scope","scope_id","key")
);
--> statement-breakpoint
CREATE TABLE "machines" (
	"revoked_at" timestamp(3) with time zone,
	"superseded_by" text COLLATE "C",
	"id" text COLLATE "C",
	"name" text COLLATE "C" NOT NULL,
	"hostname" text COLLATE "C" NOT NULL,
	"token_hash" text COLLATE "C" NOT NULL,
	"credential_kind" text COLLATE "C" DEFAULT 'bearer-hash' NOT NULL,
	"public_key" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"last_seen_at" timestamp(3) with time zone NOT NULL,
	"inventory_json" json,
	"harness_versions_json" json,
	"harness_descriptors" json,
	"conversation_scan_diagnostics" json,
	"podium_managed" boolean DEFAULT true NOT NULL,
	"update_channel" text COLLATE "C" DEFAULT 'stable' NOT NULL,
	"update_channel_override" text COLLATE "C",
	"app_version" text COLLATE "C",
	"wire_schema_digest" text COLLATE "C",
	"install_kind" text COLLATE "C",
	"delivery_caps_json" json,
	"log_level_json" json,
	"log_level_revision" bigint DEFAULT 0 NOT NULL,
	"presence_source" text COLLATE "C",
	"service_assignment_json" json DEFAULT '{"server":false,"agentExecution":true}' NOT NULL,
	"assignment_evidence_json" json,
	"availability_json" json,
	"service_report_json" json,
	"build_reported_at" timestamp(3) with time zone,
	"components_json" json,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machines_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "machines_credential_material" CHECK ((
  ("credential_kind" = 'bearer-hash' AND "token_hash" <> '' AND "public_key" IS NULL)
  OR ("credential_kind" = 'ed25519' AND "token_hash" = '' AND "public_key" IS NOT NULL
      AND length("public_key") = 51 AND substr("public_key", 1, 8) = 'ed25519:')
  OR ("credential_kind" = 'pending' AND "token_hash" = '' AND "public_key" IS NULL)
))
);
--> statement-breakpoint
CREATE TABLE "maintenance_commands" (
	"job_kind" text COLLATE "C",
	"run_key" text COLLATE "C",
	"result_json" json NOT NULL,
	"applied_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "maintenance_commands_pk" PRIMARY KEY("workspace_id","job_kind","run_key")
);
--> statement-breakpoint
CREATE TABLE "member_window_presence" (
	"workspace_id" text COLLATE "C",
	"member_id" text COLLATE "C",
	"leases_json" json NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "member_window_presence_pkey" PRIMARY KEY("workspace_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "memory_fact_evidence" (
	"id" text COLLATE "C",
	"fact_id" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"at" timestamp(3) with time zone NOT NULL,
	"at_ms" bigint NOT NULL,
	"session_id" text COLLATE "C",
	"message_id" text COLLATE "C",
	"said_by_person" boolean NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "memory_fact_evidence_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "memory_facts" (
	"id" text COLLATE "C",
	"owner_user_id" text COLLATE "C" NOT NULL,
	"scope" text COLLATE "C" NOT NULL,
	"bot_id" text COLLATE "C" NOT NULL,
	"tier" text COLLATE "C" NOT NULL,
	"text" text COLLATE "C" NOT NULL,
	"normalized" text COLLATE "C" NOT NULL,
	"said_by_person" boolean NOT NULL,
	"learned_by_session_id" text COLLATE "C",
	"learned_by_name" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"half_life_ms" bigint,
	"reinforced_at_ms" bigint NOT NULL,
	"fades_at_ms" bigint,
	"replaced_by" text COLLATE "C",
	"valid_until" timestamp(3) with time zone,
	"pinned" boolean NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "memory_facts_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "message_reads" (
	"message_id" text COLLATE "C",
	"session_id" text COLLATE "C",
	"read_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "message_reads_pk" PRIMARY KEY("workspace_id","message_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "message_spawn_budgets" (
	"issue_key" text COLLATE "C",
	"day" text COLLATE "C",
	"count" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "message_spawn_budgets_pk" PRIMARY KEY("workspace_id","issue_key","day")
);
--> statement-breakpoint
CREATE TABLE "message_wake_cooldowns" (
	"key" text COLLATE "C",
	"attempted_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "message_wake_cooldowns_pk" PRIMARY KEY("workspace_id","key")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" text COLLATE "C",
	"thread_id" text COLLATE "C" NOT NULL,
	"in_reply_to" text COLLATE "C",
	"from_kind" text COLLATE "C" NOT NULL,
	"from_session" text COLLATE "C",
	"from_issue" text COLLATE "C",
	"actor_kind" text COLLATE "C",
	"actor_id" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"delegation_ref" text COLLATE "C",
	"to_kind" text COLLATE "C" NOT NULL,
	"to_id" text COLLATE "C",
	"kind" text COLLATE "C" DEFAULT 'message' NOT NULL,
	"urgency" text COLLATE "C" DEFAULT 'fyi' NOT NULL,
	"lifecycle" text COLLATE "C" DEFAULT 'wait' NOT NULL,
	"body" text COLLATE "C" NOT NULL,
	"attachments_json" json,
	"expires_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone NOT NULL,
	"delivery_status" text COLLATE "C" DEFAULT 'stored' NOT NULL,
	"delivery_held" text COLLATE "C",
	"delivered_at" timestamp(3) with time zone,
	"delivered_to" text COLLATE "C",
	"acked_by" text COLLATE "C",
	"hop" bigint DEFAULT 0 NOT NULL,
	"clamped_from" json,
	"reminded_at" timestamp(3) with time zone,
	"from_name" text COLLATE "C",
	"read_at" timestamp(3) with time zone,
	"injected_at" timestamp(3) with time zone,
	"delivery_deferred_at" timestamp(3) with time zone,
	"delivery_deferred_reason" text COLLATE "C",
	"dead_lettered_at" timestamp(3) with time zone,
	"expects_response" boolean DEFAULT false NOT NULL,
	"fact_key" text COLLATE "C",
	"fact_target" text COLLATE "C",
	"transcript_item_id" text COLLATE "C",
	"transcript_item_cursor" text COLLATE "C",
	"harness_ref_json" json,
	"notice_dismissed_at" timestamp(3) with time zone,
	"retract_requested_at" timestamp(3) with time zone,
	"context" text COLLATE "C",
	"context_at" timestamp(3) with time zone,
	"focus_json" json,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "messages_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "messages_check_5" CHECK (from_kind IN ('operator','agent','system')),
	CONSTRAINT "messages_check_6" CHECK (to_kind IN ('issue','session','operator')),
	CONSTRAINT "messages_check_7" CHECK (kind IN ('message','ack','notification','question')),
	CONSTRAINT "messages_check_8" CHECK (urgency IN ('fyi','next-turn','interrupt')),
	CONSTRAINT "messages_check_9" CHECK (lifecycle IN ('wait','wake')),
	CONSTRAINT "messages_delivery_status" CHECK (delivery_status IN ('stored','dispatched','reached-machine','typing','typed','accepted','confirmed','cancelled','failed','expired','unknown')),
	CONSTRAINT "messages_delivery_held" CHECK (delivery_held IN ('memory','durable'))
);
--> statement-breakpoint
CREATE TABLE "meta" (
	"key" text COLLATE "C" PRIMARY KEY,
	"value" text COLLATE "C" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_login_attempts" (
	"workspace_id" text COLLATE "C",
	"user_id" text COLLATE "C",
	"harness" text COLLATE "C",
	"machine_id" text COLLATE "C" NOT NULL,
	"session_id" text COLLATE "C" NOT NULL,
	"state" text COLLATE "C" NOT NULL,
	"error" text COLLATE "C",
	"updated_at" bigint NOT NULL,
	CONSTRAINT "native_login_attempts_pk" PRIMARY KEY("workspace_id","user_id","harness"),
	CONSTRAINT "native_login_attempts_state" CHECK (state IN ('running', 'refreshing', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "native_login_opt_ins" (
	"owner_user_id" text COLLATE "C",
	"harness" text COLLATE "C",
	"fingerprint" text COLLATE "C",
	"enabled" bigint NOT NULL,
	"revision" bigint NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "native_login_opt_ins_pk" PRIMARY KEY("workspace_id","owner_user_id","harness","fingerprint")
);
--> statement-breakpoint
CREATE TABLE "native_login_transfers" (
	"owner_user_id" text COLLATE "C",
	"harness" text COLLATE "C",
	"fingerprint" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"outcome" text COLLATE "C" NOT NULL,
	"revision" bigint NOT NULL,
	"at" text COLLATE "C" NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "native_login_transfers_pk" PRIMARY KEY("workspace_id","owner_user_id","harness","fingerprint","machine_id"),
	CONSTRAINT "native_login_transfers_outcome" CHECK (outcome IN ('installed', 'preserved'))
);
--> statement-breakpoint
CREATE TABLE "notices" (
	"id" text COLLATE "C",
	"recipient_user_id" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"subject_kind" text COLLATE "C" NOT NULL,
	"subject_id" text COLLATE "C" NOT NULL,
	"subject_anchor" text COLLATE "C",
	"title" text COLLATE "C" NOT NULL,
	"body" text COLLATE "C",
	"dedupe_key" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"read_at" timestamp(3) with time zone,
	"resolved_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "notices_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "notification_facts" (
	"fact_key" text COLLATE "C",
	"target" text COLLATE "C",
	"source" text COLLATE "C",
	"issue_id" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"expires_at" timestamp(3) with time zone,
	"consumed_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "notification_facts_pk" PRIMARY KEY("workspace_id","fact_key","target")
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"session_id" text COLLATE "C",
	"message" text COLLATE "C" NOT NULL,
	"actions" json NOT NULL,
	"artifacts" json,
	"created_at" timestamp(3) with time zone NOT NULL,
	"input_seen_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "offers_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"id" text COLLATE "C",
	"kind" text COLLATE "C" NOT NULL,
	"exclusion_group" text COLLATE "C" NOT NULL,
	"state" text COLLATE "C" NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"finished_at" bigint,
	"payload" json NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "operations_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "pending_interactions" (
	"id" text COLLATE "C",
	"session_id" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"payload_json" json NOT NULL,
	"source" text COLLATE "C" NOT NULL,
	"answerable" text COLLATE "C" NOT NULL,
	"fingerprint" text COLLATE "C" NOT NULL,
	"status" text COLLATE "C" DEFAULT 'asked' NOT NULL,
	"policy_verdict" text COLLATE "C",
	"asked_at" timestamp(3) with time zone NOT NULL,
	"expires_at" timestamp(3) with time zone,
	"answered_at" timestamp(3) with time zone,
	"answered_by" text COLLATE "C",
	"answer_json" json,
	"delivered_via" text COLLATE "C",
	"expired_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "pending_interactions_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "pending_interactions_status_check" CHECK (status IN ('asked','answered','expired','superseded')),
	CONSTRAINT "pending_interactions_kind_check" CHECK (kind IN ('permission','question','plan-approval','elicitation','login','recovery')),
	CONSTRAINT "pending_interactions_source_check" CHECK (source IN ('protocol','sdk-callback','hook','screen-classifier'))
);
--> statement-breakpoint
CREATE TABLE "pending_uploads" (
	"id" text COLLATE "C",
	"owner_user_id" text COLLATE "C" NOT NULL,
	"filename" text COLLATE "C" NOT NULL,
	"entry" text COLLATE "C" NOT NULL,
	"media_type" text COLLATE "C" NOT NULL,
	"size" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"claimed_issue_id" text COLLATE "C",
	"claimed_artifact_id" text COLLATE "C",
	"move" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "pending_uploads_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "pending_uploads_move" CHECK (move IS NULL OR move IN ('claiming', 'releasing')),
	CONSTRAINT "pending_uploads_claim_pair" CHECK ((claimed_issue_id IS NULL) = (claimed_artifact_id IS NULL))
);
--> statement-breakpoint
CREATE TABLE "pins" (
	"user_id" text COLLATE "C",
	"kind" text COLLATE "C",
	"id" text COLLATE "C",
	"pinned_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "pins_pk" PRIMARY KEY("workspace_id","user_id","kind","id")
);
--> statement-breakpoint
CREATE TABLE "podium_events" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "podium_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"ts" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"subject" text COLLATE "C" NOT NULL,
	"repo_path" text COLLATE "C",
	"payload" json DEFAULT '{}' NOT NULL,
	"workspace_id" text COLLATE "C" NOT NULL,
	CONSTRAINT "podium_events_workspace_id_id_unique" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "queued_messages" (
	"id" text COLLATE "C",
	"session_id" text COLLATE "C" NOT NULL,
	"text" text COLLATE "C" NOT NULL,
	"queued_at" bigint NOT NULL,
	"input_origin" text COLLATE "C" DEFAULT 'unknown' NOT NULL,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"delivery_owner" text COLLATE "C",
	"principal_kind" text COLLATE "C" DEFAULT 'system' NOT NULL,
	"principal_ref" text COLLATE "C" DEFAULT 'legacy-session-inbox' NOT NULL,
	"delegation_ref" text COLLATE "C",
	"actor_kind" text COLLATE "C" DEFAULT 'system' NOT NULL,
	"actor_id" text COLLATE "C" DEFAULT 'legacy-session-inbox' NOT NULL,
	"on_behalf_of" text COLLATE "C",
	"source_message_id" text COLLATE "C",
	"delivery" text COLLATE "C" DEFAULT 'when-ready' NOT NULL,
	"attachments_json" json,
	"delivery_waiting_reason" text COLLATE "C",
	"retract_state" text COLLATE "C",
	"failure_reported_at" bigint,
	"workspace_id" text COLLATE "C",
	"queue_order" bigint DEFAULT 0 NOT NULL,
	"delivery_journal" text COLLATE "C",
	CONSTRAINT "queued_messages_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "queued_messages_principal_kind" CHECK (principal_kind IN ('user','agent','system')),
	CONSTRAINT "queued_messages_actor_kind" CHECK (actor_kind IN ('user','agent','system'))
);
--> statement-breakpoint
CREATE TABLE "quota_windows" (
	"account_key" text COLLATE "C",
	"agent" text COLLATE "C" NOT NULL,
	"window_key" text COLLATE "C",
	"resets_at_bucket" bigint,
	"label" text COLLATE "C" NOT NULL,
	"scope_model" text COLLATE "C",
	"plan" text COLLATE "C",
	"resets_at_ms" bigint NOT NULL,
	"started_at_ms" bigint,
	"window_minutes" bigint NOT NULL,
	"first_seen_ms" bigint NOT NULL,
	"last_seen_ms" bigint NOT NULL,
	"first_percent" double precision NOT NULL,
	"peak_percent" double precision NOT NULL,
	"last_percent" double precision NOT NULL,
	"sample_count" bigint NOT NULL,
	"partial" boolean NOT NULL,
	"source" text COLLATE "C" NOT NULL,
	"trail_json" json NOT NULL,
	"owner_user_id" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "quota_windows_pk" PRIMARY KEY("workspace_id","account_key","window_key","resets_at_bucket")
);
--> statement-breakpoint
CREATE TABLE "recap_watermarks" (
	"reader" text COLLATE "C",
	"session_id" text COLLATE "C",
	"watermark" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "recap_watermarks_pk" PRIMARY KEY("workspace_id","reader","session_id")
);
--> statement-breakpoint
CREATE TABLE "repo_draft_seq" (
	"repo_id" text COLLATE "C",
	"next_seq" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "repo_draft_seq_pk" PRIMARY KEY("workspace_id","repo_id")
);
--> statement-breakpoint
CREATE TABLE "repo_prefixes" (
	"repo_id" text COLLATE "C",
	"prefix" text COLLATE "C" NOT NULL,
	"default_parent_branch" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "repo_prefixes_pk" PRIMARY KEY("workspace_id","repo_id"),
	CONSTRAINT "repo_prefixes_prefix_unique" UNIQUE("workspace_id","prefix")
);
--> statement-breakpoint
CREATE TABLE "repos" (
	"machine_id" text COLLATE "C",
	"path" text COLLATE "C",
	"origin_url" text COLLATE "C",
	"repo_name" text COLLATE "C",
	"added_at" timestamp(3) with time zone NOT NULL,
	"repo_id" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "repos_pk" PRIMARY KEY("workspace_id","machine_id","path")
);
--> statement-breakpoint
CREATE TABLE "runtime_event_checkpoints" (
	"session_id" text COLLATE "C",
	"observer_generation" bigint NOT NULL,
	"cursor_json" json NOT NULL,
	"turn_epoch" bigint NOT NULL,
	"closed_turn_epoch" bigint,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"turn_state_json" json,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "runtime_event_checkpoints_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "runtime_event_projection_cursors" (
	"projector" text COLLATE "C",
	"last_event_id" bigint NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "runtime_event_projection_cursors_pk" PRIMARY KEY("workspace_id","projector")
);
--> statement-breakpoint
CREATE TABLE "schema_floor" (
	"id" bigint,
	"floor" bigint NOT NULL,
	CONSTRAINT "schema_floor_pk" PRIMARY KEY("id"),
	CONSTRAINT "schema_floor_one_row" CHECK (id = 1)
);
--> statement-breakpoint
CREATE TABLE "server_secrets" (
	"key" text COLLATE "C" PRIMARY KEY,
	"value" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_activity" (
	"session_id" text COLLATE "C",
	"busy" boolean NOT NULL,
	"active" boolean NOT NULL,
	"last_input_at" timestamp(3) with time zone,
	"last_human_input_at" timestamp(3) with time zone,
	"last_output_at" timestamp(3) with time zone,
	"activity_at" timestamp(3) with time zone,
	"submitted_at" timestamp(3) with time zone,
	"person_submitted_at" timestamp(3) with time zone,
	"observed_at" timestamp(3) with time zone NOT NULL,
	"machine_id" text COLLATE "C" NOT NULL,
	"saved_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_activity_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_context_use" (
	"session_id" text COLLATE "C",
	"used_tokens" bigint,
	"capacity_tokens" bigint,
	"percent" bigint NOT NULL,
	"measured_at" timestamp(3) with time zone NOT NULL,
	"observed_at" timestamp(3) with time zone NOT NULL,
	"machine_id" text COLLATE "C" NOT NULL,
	"saved_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_context_use_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_drafts" (
	"session_id" text COLLATE "C",
	"text" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"rev" bigint DEFAULT 0 NOT NULL,
	"origin" text COLLATE "C",
	"history" json,
	"listed_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_drafts_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_message_hops" (
	"session_id" text COLLATE "C",
	"hop" bigint NOT NULL,
	"set_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_message_hops_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_observation_checkpoints" (
	"session_id" text COLLATE "C",
	"schema_version" bigint DEFAULT 1 NOT NULL,
	"provider" text COLLATE "C" NOT NULL,
	"provider_session_id" text COLLATE "C",
	"binding_version" bigint DEFAULT 0 NOT NULL,
	"observation_generation" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_observation_checkpoints_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_observation_rebinds" (
	"session_id" text COLLATE "C",
	"provider" text COLLATE "C" NOT NULL,
	"from_provider_session_id" text COLLATE "C",
	"from_binding_version" bigint NOT NULL,
	"from_observation_generation" bigint NOT NULL,
	"to_provider_session_id" text COLLATE "C" NOT NULL,
	"resulting_binding_version" bigint NOT NULL,
	"resulting_observation_generation" bigint NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_observation_rebinds_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_parking_facts" (
	"session_id" text COLLATE "C",
	"machine_id" text COLLATE "C" NOT NULL,
	"revision" bigint NOT NULL,
	"value" text COLLATE "C" NOT NULL,
	"updated_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_parking_facts_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_tool_tokens" (
	"session_id" text COLLATE "C",
	"salt" text COLLATE "C" NOT NULL,
	"token_hash" text COLLATE "C" NOT NULL,
	"created_at" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_tool_tokens_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "session_user_state" (
	"user_id" text COLLATE "C",
	"session_id" text COLLATE "C",
	"read_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "session_user_state_pk" PRIMARY KEY("workspace_id","user_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text COLLATE "C",
	"owner_user_id" text COLLATE "C" NOT NULL,
	"agent_kind" text COLLATE "C" NOT NULL,
	"model" text COLLATE "C",
	"effort" text COLLATE "C",
	"requested_model" text COLLATE "C",
	"requested_effort" text COLLATE "C",
	"account_id" text COLLATE "C",
	"credential_id" text COLLATE "C",
	"effective_auth" json,
	"credential_mismatch" json,
	"login_harness" text COLLATE "C",
	"cwd" text COLLATE "C" NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"origin_kind" text COLLATE "C" NOT NULL,
	"conversation_id" text COLLATE "C",
	"resume_kind" text COLLATE "C",
	"resume_value" text COLLATE "C",
	"selected_driver_id" text COLLATE "C",
	"requested_driver_id" text COLLATE "C",
	"bound_driver_id" text COLLATE "C",
	"bound_driver_capabilities" text COLLATE "C",
	"agent_color" text COLLATE "C",
	"agent_state_json" json,
	"agent_state_live" boolean DEFAULT false NOT NULL,
	"observed_model" text COLLATE "C",
	"observed_effort" text COLLATE "C",
	"observed_mode" text COLLATE "C",
	"launch_posture_json" json,
	"handoff_target_machine_id" text COLLATE "C",
	"conversation_binding" text COLLATE "C",
	"status" text COLLATE "C" NOT NULL,
	"exit_code" bigint,
	"spawn_failure" text COLLATE "C",
	"durable_label" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"last_active_at" timestamp(3) with time zone NOT NULL,
	"name" text COLLATE "C",
	"archived" boolean DEFAULT false NOT NULL,
	"work_state" text COLLATE "C",
	"machine_id" text COLLATE "C" NOT NULL,
	"last_resumed_at" timestamp(3) with time zone,
	"spawned_by" text COLLATE "C",
	"issue_id" text COLLATE "C",
	"stopped_at" timestamp(3) with time zone,
	"stop_reason" text COLLATE "C",
	"oom_killed_at" timestamp(3) with time zone,
	"deleted_at" timestamp(3) with time zone,
	"deleted_by_issue_id" text COLLATE "C",
	"deletion_source" text COLLATE "C",
	"workflow_run_id" text COLLATE "C",
	"workflow_step_id" text COLLATE "C",
	"agent_profile_id" text COLLATE "C",
	"name_source" text COLLATE "C",
	"ref_issue_id" text COLLATE "C",
	"ref_letter" text COLLATE "C",
	"ref_draft" bigint,
	"terminal_cols" bigint DEFAULT 80 NOT NULL,
	"terminal_rows" bigint DEFAULT 24 NOT NULL,
	"working_ms_total" bigint,
	"delegation" json,
	"created_by_actor_kind" text COLLATE "C",
	"created_by_actor_id" text COLLATE "C",
	"created_by_on_behalf_of" text COLLATE "C",
	"desired" text COLLATE "C",
	"desired_force" boolean DEFAULT false NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"observed_revision" bigint DEFAULT 1 NOT NULL,
	"lifecycle_failure" text COLLATE "C",
	"desired_by_user" text COLLATE "C",
	"desired_by_agent" text COLLATE "C",
	"asks_user" boolean DEFAULT false NOT NULL,
	"concertmaster" boolean DEFAULT false NOT NULL,
	"title_locked" boolean DEFAULT false NOT NULL,
	"stopping_json" json,
	"start_waits_on" text COLLATE "C",
	"start_run_json" json,
	"pending_conversation_move_json" text COLLATE "C",
	"adopt_move_id" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "sessions_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "sessions_stop_reason_check" CHECK (stop_reason IS NULL OR stop_reason IN ('self', 'parent', 'forced', 'exited')),
	CONSTRAINT "sessions_created_by_actor_kind" CHECK (created_by_actor_kind IS NULL OR created_by_actor_kind IN ('user', 'agent', 'machine', 'system')),
	CONSTRAINT "sessions_created_by_system_has_no_human" CHECK (created_by_actor_kind <> 'system' OR created_by_on_behalf_of IS NULL)
);
--> statement-breakpoint
CREATE TABLE "settings_audit_events" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "settings_audit_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"command" text COLLATE "C" NOT NULL,
	"outcome" text COLLATE "C" NOT NULL,
	"actor_kind" text COLLATE "C" NOT NULL,
	"actor_id" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"detail_json" json DEFAULT '{}' NOT NULL,
	"redacted_paths" json DEFAULT '[]' NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C" NOT NULL,
	CONSTRAINT "settings_audit_events_workspace_id_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "settings_audit_events_outcome" CHECK (outcome IN ('applied', 'refused')),
	CONSTRAINT "settings_audit_events_actor_kind" CHECK (actor_kind IN ('user', 'agent', 'machine', 'system', 'platform')),
	CONSTRAINT "settings_audit_events_system_has_no_human" CHECK (actor_kind <> 'system' OR on_behalf_of IS NULL)
);
--> statement-breakpoint
CREATE TABLE "snoozes" (
	"user_id" text COLLATE "C",
	"session_id" text COLLATE "C",
	"snoozed_until" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "snoozes_pk" PRIMARY KEY("workspace_id","user_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "steward_state" (
	"key" text COLLATE "C",
	"value" text COLLATE "C" NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "steward_state_pk" PRIMARY KEY("workspace_id","key")
);
--> statement-breakpoint
CREATE TABLE "subscription_deliveries" (
	"subscription_id" text COLLATE "C",
	"event_id" bigint,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "subscription_deliveries_pk" PRIMARY KEY("workspace_id","subscription_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" text COLLATE "C",
	"subscriber_kind" text COLLATE "C" NOT NULL,
	"subscriber_id" text COLLATE "C" NOT NULL,
	"event" text COLLATE "C" NOT NULL,
	"source_kind" text COLLATE "C" NOT NULL,
	"source_ref" text COLLATE "C" NOT NULL,
	"deliver_nudge" boolean DEFAULT true NOT NULL,
	"deliver_notify" boolean DEFAULT false NOT NULL,
	"origin" text COLLATE "C" DEFAULT 'custom' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "subscriptions_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sync_access_moves" (
	"workspace_id" text COLLATE "C",
	"human_id" text COLLATE "C",
	"seq" bigint NOT NULL,
	CONSTRAINT "sync_access_moves_pkey" PRIMARY KEY("workspace_id","human_id")
);
--> statement-breakpoint
CREATE TABLE "sync_capture" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "sync_capture_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text COLLATE "C" NOT NULL,
	"source" bigint NOT NULL,
	"op" text COLLATE "C" NOT NULL,
	"old_key" text COLLATE "C",
	"new_key" text COLLATE "C",
	"changed" text COLLATE "C",
	"undrained" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_capture_guard" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "sync_capture_guard_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1)
);
--> statement-breakpoint
CREATE TABLE "sync_feed" (
	"workspace_id" text COLLATE "C",
	"feed_id" text COLLATE "C" NOT NULL,
	"epoch" text COLLATE "C" NOT NULL,
	"minted_at" bigint NOT NULL,
	"head_seq" bigint NOT NULL,
	"floor_seq" bigint NOT NULL,
	"suspended_level" text COLLATE "C",
	"live_holder" text COLLATE "C",
	"live_address" text COLLATE "C",
	"live_epoch" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "sync_feed_pk" PRIMARY KEY("workspace_id")
);
--> statement-breakpoint
CREATE TABLE "sync_kind" (
	"workspace_id" text COLLATE "C",
	"kind" text COLLATE "C",
	"generation" bigint NOT NULL,
	CONSTRAINT "sync_kind_pkey" PRIMARY KEY("workspace_id","kind")
);
--> statement-breakpoint
CREATE TABLE "tab_order" (
	"user_id" text COLLATE "C",
	"worktree" text COLLATE "C",
	"ids" json NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "tab_order_pk" PRIMARY KEY("workspace_id","user_id","worktree")
);
--> statement-breakpoint
CREATE TABLE "transcript_costs" (
	"machine_id" text COLLATE "C",
	"native_id" text COLLATE "C",
	"path" text COLLATE "C" NOT NULL,
	"harness" text COLLATE "C" NOT NULL,
	"session_id" text COLLATE "C",
	"issue_id" text COLLATE "C",
	"scanned_bytes" bigint DEFAULT 0 NOT NULL,
	"first_ts_ms" bigint DEFAULT 0 NOT NULL,
	"last_ts_ms" bigint DEFAULT 0 NOT NULL,
	"messages" bigint DEFAULT 0 NOT NULL,
	"models_json" json NOT NULL,
	"window_models_json" json DEFAULT '[]' NOT NULL,
	"window_since_ms" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "transcript_costs_pk" PRIMARY KEY("workspace_id","machine_id","native_id")
);
--> statement-breakpoint
CREATE TABLE "transcript_text" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "transcript_text_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" text COLLATE "C" NOT NULL,
	"machine_id" text COLLATE "C" NOT NULL,
	"native_id" text COLLATE "C" NOT NULL,
	"item_uuid" text COLLATE "C",
	"ts" text COLLATE "C",
	"content" text COLLATE "C" NOT NULL,
	"search" tsvector GENERATED ALWAYS AS (to_tsvector('simple', translate(left("content", 250000), '!"#$%&''()*+,-./:;<=>?@[\]^_`{|}~ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĐĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦĨĩĪīĬĭĮįİĲĴĵĶķĹĺĻļĽľĿŁŃńŅņŇňŊŌōŎŏŐőŒŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŦŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžſƁƂƄƆƇƉƊƋƎƏƐƑƓƔƖƗƘƜƝƟƠơƢƤƦƧƩƬƮƯưƱƲƳƵƷƸƼǄǅǇǈǊǋǍǎǏǐǑǒǓǔǕǗǙǛǞǠǢǤǦǧǨǩǪǫǬǮǰǱǲǴǵǶǷǸǹǺǼǾȀȁȂȃȄȅȆȇȈȉȊȋȌȍȎȏȐȑȒȓȔȕȖȗȘșȚțȜȞȟȠȢȤȦȧȨȩȪȬȮȯȰȲȳȺȻȽȾɁɃɄɅɆɈɊɌɎ', '                                aaaaaaæceeeeiiiiðnoooooøuuuuyþaaaaaaceeeeiiiinooooouuuuyyaaaaaaccccccccddđeeeeeeeeeegggggggghhħiiiiiiiiiĳjjkkllllllŀłnnnnnnŋooooooœrrrrrrssssssssttttŧuuuuuuuuuuuuwwyyyzzzzzzsɓƃƅɔƈɖɗƌǝəɛƒɠɣɩɨƙɯɲɵooƣƥʀƨʃƭʈuuʊʋƴƶʒƹƽǆǆǉǉǌǌaaiioouuǖǘǚǜǟǡǣǥggkkooǭǯjǳǳggƕƿnnǻǽǿaaaaeeeeiiiioooorrrruuuussttȝhhƞȣȥaaeeȫȭooȱyyⱥȼƚⱦɂƀʉʌɇɉɋɍɏ'))) STORED NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upstream_outbox" (
	"mutation_id" text COLLATE "C",
	"proc" text COLLATE "C" NOT NULL,
	"input" text COLLATE "C" NOT NULL,
	"queued_at" bigint NOT NULL,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"workspace_id" text COLLATE "C",
	"queue_order" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "upstream_outbox_pk" PRIMARY KEY("workspace_id","mutation_id")
);
--> statement-breakpoint
CREATE TABLE "user_dock_shell" (
	"user_id" text COLLATE "C",
	"worktree_key" text COLLATE "C",
	"session_id" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "user_dock_shell_pk" PRIMARY KEY("workspace_id","user_id","worktree_key")
);
--> statement-breakpoint
CREATE TABLE "user_layout" (
	"user_id" text COLLATE "C",
	"key" text COLLATE "C",
	"value" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "user_layout_pk" PRIMARY KEY("workspace_id","user_id","key")
);
--> statement-breakpoint
CREATE TABLE "user_preferences" (
	"user_id" text COLLATE "C",
	"key" text COLLATE "C",
	"value" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "user_preferences_pk" PRIMARY KEY("workspace_id","user_id","key")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text COLLATE "C",
	"display_name" text COLLATE "C" NOT NULL,
	"email" text COLLATE "C",
	"account_id" text COLLATE "C",
	"avatar" text COLLATE "C",
	"role" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"disabled_at" timestamp(3) with time zone,
	"removed_at" timestamp(3) with time zone,
	"authz_generation" bigint DEFAULT 0 NOT NULL,
	"authz_changed_at" timestamp(3) with time zone,
	"membership_version" bigint DEFAULT 0 NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "users_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "vault_key" (
	"id" bigint,
	"key_id" text COLLATE "C" NOT NULL,
	"wrapped_data_key" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "vault_key_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "vault_key_one_row" CHECK (id = 1)
);
--> statement-breakpoint
CREATE TABLE "workflow_bindings" (
	"target_kind" text COLLATE "C",
	"target_id" text COLLATE "C",
	"revision_id" text COLLATE "C" NOT NULL,
	"updated_by_kind" text COLLATE "C" NOT NULL,
	"updated_by_id" text COLLATE "C",
	"updated_at" timestamp(3) with time zone NOT NULL,
	"owner_user_id" text COLLATE "C" NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "workflow_bindings_pk" PRIMARY KEY("workspace_id","target_kind","target_id"),
	CONSTRAINT "workflow_bindings_check_13" CHECK (target_kind IN ('global', 'repository', 'issue', 'session')),
	CONSTRAINT "workflow_bindings_check_14" CHECK (updated_by_kind IN ('operator', 'session'))
);
--> statement-breakpoint
CREATE TABLE "workflow_events" (
	"id" bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "workflow_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workflow_id" text COLLATE "C",
	"run_id" text COLLATE "C",
	"kind" text COLLATE "C" NOT NULL,
	"actor_kind" text COLLATE "C" NOT NULL,
	"actor_id" text COLLATE "C",
	"on_behalf_of" text COLLATE "C",
	"payload_json" json DEFAULT '{}' NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	"workspace_id" text COLLATE "C" NOT NULL,
	CONSTRAINT "workflow_events_workspace_id_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "workflow_events_check_19" CHECK (actor_kind IN ('operator', 'session'))
);
--> statement-breakpoint
CREATE TABLE "workflow_revisions" (
	"id" text COLLATE "C",
	"workflow_id" text COLLATE "C" NOT NULL,
	"version" bigint NOT NULL,
	"instructions" text COLLATE "C" NOT NULL,
	"steps_json" json DEFAULT '[]' NOT NULL,
	"created_by_kind" text COLLATE "C" NOT NULL,
	"created_by_id" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"published_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "workflow_revisions_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "workflow_revisions_workspace_id_workflow_id_version_unique" UNIQUE("workspace_id","workflow_id","version"),
	CONSTRAINT "workflow_revisions_check_11" CHECK (version > 0),
	CONSTRAINT "workflow_revisions_check_12" CHECK (created_by_kind IN ('operator', 'session'))
);
--> statement-breakpoint
CREATE TABLE "workflow_run_steps" (
	"run_id" text COLLATE "C",
	"step_id" text COLLATE "C",
	"position" bigint NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"instructions" text COLLATE "C" DEFAULT '' NOT NULL,
	"completion_guidance" text COLLATE "C" DEFAULT '' NOT NULL,
	"agent_profile_id" text COLLATE "C",
	"agent_profile_json" json,
	"status" text COLLATE "C" NOT NULL,
	"assigned_session_id" text COLLATE "C",
	"attempt" bigint DEFAULT 1 NOT NULL,
	"summary" text COLLATE "C" DEFAULT '' NOT NULL,
	"evidence_json" json DEFAULT '{}' NOT NULL,
	"observation_json" json,
	"warnings_json" json DEFAULT '[]' NOT NULL,
	"started_at" timestamp(3) with time zone,
	"completed_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "workflow_run_steps_pk" PRIMARY KEY("workspace_id","run_id","step_id"),
	CONSTRAINT "workflow_run_steps_workspace_id_run_id_position_unique" UNIQUE("workspace_id","run_id","position"),
	CONSTRAINT "workflow_run_steps_check_16" CHECK (position >= 0),
	CONSTRAINT "workflow_run_steps_check_17" CHECK (status IN ('pending', 'active', 'blocked', 'complete', 'skipped')),
	CONSTRAINT "workflow_run_steps_check_18" CHECK (attempt > 0)
);
--> statement-breakpoint
CREATE TABLE "workflow_runs" (
	"id" text COLLATE "C",
	"subject_kind" text COLLATE "C" NOT NULL,
	"subject_id" text COLLATE "C" NOT NULL,
	"coordinator_session_id" text COLLATE "C" NOT NULL,
	"revision_id" text COLLATE "C" NOT NULL,
	"status" text COLLATE "C" NOT NULL,
	"supersedes_run_id" text COLLATE "C",
	"started_at" timestamp(3) with time zone NOT NULL,
	"completed_at" timestamp(3) with time zone,
	"owner_user_id" text COLLATE "C" NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "workflow_runs_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "workflow_runs_check_23" CHECK (subject_kind IN ('issue', 'session')),
	CONSTRAINT "workflow_runs_check_24" CHECK (status IN ('active', 'blocked', 'complete', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "workflows" (
	"id" text COLLATE "C",
	"name" text COLLATE "C" NOT NULL,
	"description" text COLLATE "C" DEFAULT '' NOT NULL,
	"scope" text COLLATE "C" NOT NULL,
	"scope_ref" text COLLATE "C",
	"latest_revision_id" text COLLATE "C",
	"archived_at" timestamp(3) with time zone,
	"created_by_kind" text COLLATE "C" NOT NULL,
	"created_by_id" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	"owner_user_id" text COLLATE "C" NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "workflows_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "workflows_check_21" CHECK (scope IN ('global', 'repository', 'task')),
	CONSTRAINT "workflows_check_22" CHECK (created_by_kind IN ('operator', 'session'))
);
--> statement-breakpoint
CREATE TABLE "workspace_lifecycle_events" (
	"workspace_id" text COLLATE "C",
	"id" text COLLATE "C",
	"at" bigint NOT NULL,
	"event" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C",
	"level" text COLLATE "C",
	"by" text COLLATE "C" NOT NULL,
	"detail" text COLLATE "C",
	CONSTRAINT "workspace_lifecycle_events_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "workspace_meta" (
	"workspace_id" text COLLATE "C",
	"key" text COLLATE "C",
	"value" text COLLATE "C" NOT NULL,
	CONSTRAINT "workspace_meta_pk" PRIMARY KEY("workspace_id","key")
);
--> statement-breakpoint
CREATE TABLE "workspace_secrets" (
	"workspace_id" text COLLATE "C",
	"key" text COLLATE "C",
	"value" text COLLATE "C" NOT NULL,
	"updated_at" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "workspace_secrets_pk" PRIMARY KEY("workspace_id","key")
);
--> statement-breakpoint
CREATE TABLE "workspace_state" (
	"workspace_id" text COLLATE "C",
	"created_at" bigint NOT NULL,
	"deleted_at" bigint,
	"purge_started_at" bigint,
	"blobs_removed_at" bigint,
	CONSTRAINT "workspace_state_pk" PRIMARY KEY("workspace_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_suspensions" (
	"workspace_id" text COLLATE "C",
	"kind" text COLLATE "C",
	"level" text COLLATE "C" NOT NULL,
	"reason" text COLLATE "C" NOT NULL,
	"set_by" text COLLATE "C" NOT NULL,
	"set_at" bigint NOT NULL,
	CONSTRAINT "workspace_suspensions_pk" PRIMARY KEY("workspace_id","kind"),
	CONSTRAINT "workspace_suspensions_kind" CHECK (kind IN ('billing', 'abuse', 'deletion')),
	CONSTRAINT "workspace_suspensions_level" CHECK (level IN ('read_only', 'suspended', 'deleting'))
);
--> statement-breakpoint
CREATE TABLE "workspace_usage" (
	"workspace_id" text COLLATE "C",
	"stored_blob_bytes" bigint NOT NULL,
	"stored_row_bytes" bigint NOT NULL,
	"accepted_upload_bytes" bigint DEFAULT 0 NOT NULL,
	"measured_at" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "workspace_usage_pk" PRIMARY KEY("workspace_id"),
	CONSTRAINT "workspace_usage_nonnegative" CHECK (stored_blob_bytes >= 0 AND stored_row_bytes >= 0 AND accepted_upload_bytes >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_owner_account_key" ON "accounts" ("workspace_id","owner_user_id","account_key");--> statement-breakpoint
CREATE INDEX "idx_accounts_account_key" ON "accounts" ("workspace_id","account_key");--> statement-breakpoint
CREATE INDEX "idx_applied_mutations_applied_at" ON "applied_mutations" ("workspace_id","applied_at");--> statement-breakpoint
CREATE INDEX "idx_approval_requests_status" ON "approval_requests" ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "idx_artifact_uploads_created" ON "artifact_uploads" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_automation_runs_automation" ON "automation_runs" ("workspace_id","automation_id","fired_at");--> statement-breakpoint
CREATE INDEX "idx_automation_runs_fired" ON "automation_runs" ("workspace_id","fired_at","id");--> statement-breakpoint
CREATE INDEX "idx_blob_deletions_due" ON "blob_deletions" ("workspace_id","due_at","key","is_prefix");--> statement-breakpoint
CREATE INDEX "idx_carried_sign_ins_expires" ON "carried_sign_ins" ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "idx_carried_sign_ins_member" ON "carried_sign_ins" ("workspace_id","member_id");--> statement-breakpoint
CREATE INDEX "idx_carried_sign_ins_label" ON "carried_sign_ins" ("workspace_id","old_label");--> statement-breakpoint
CREATE INDEX "changes_entity" ON "changes" ("workspace_id","entity","entity_id","seq");--> statement-breakpoint
CREATE INDEX "changes_event_time" ON "changes" ("workspace_id","event_time","seq");--> statement-breakpoint
CREATE INDEX "changes_names" ON "changes" ("workspace_id","seq","entity","entity_id","causation_id","mutation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chatgpt_sign_in_attempts_state_hash" ON "chatgpt_sign_in_attempts" ("workspace_id","state_hash");--> statement-breakpoint
CREATE INDEX "idx_chatgpt_sign_in_attempts_delete" ON "chatgpt_sign_in_attempts" ("workspace_id","delete_at");--> statement-breakpoint
CREATE INDEX "idx_checkout_lost_machine" ON "checkout_lost" ("workspace_id","machine_id");--> statement-breakpoint
CREATE INDEX "idx_checkout_reach_machine" ON "checkout_reach" ("workspace_id","machine_id");--> statement-breakpoint
CREATE INDEX "idx_checkouts_root" ON "checkouts" ("workspace_id","machine_id","root");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_client_sessions_session_id" ON "client_sessions" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_client_sessions_user" ON "client_sessions" ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_client_sessions_expires" ON "client_sessions" ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "idx_client_sessions_label" ON "client_sessions" ("workspace_id","label");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_cloud_machines_runtime_ref" ON "cloud_machines" ("workspace_id","runtime_ref");--> statement-breakpoint
CREATE INDEX "idx_concertmaster_entries_session" ON "concertmaster_entries" ("workspace_id","session_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "concertmaster_entries_ask_number" ON "concertmaster_entries" ("workspace_id","session_id","number");--> statement-breakpoint
CREATE INDEX "idx_conversation_incarnations_active" ON "conversation_segment_incarnations" ("workspace_id","machine_id","native_id","sequence") WHERE "retired_at" IS NULL;--> statement-breakpoint
CREATE INDEX "conversation_segment_incarnations_native" ON "conversation_segment_incarnations" ("workspace_id","machine_id","native_id","sequence");--> statement-breakpoint
CREATE INDEX "conversation_segments_podium" ON "conversation_segments" ("workspace_id","podium_id","seq_in_conv");--> statement-breakpoint
CREATE INDEX "conversation_segments_path" ON "conversation_segments" ("workspace_id","path");--> statement-breakpoint
CREATE INDEX "idx_conversations_machine_epoch" ON "conversations" ("workspace_id","machine_id","report_epoch");--> statement-breakpoint
CREATE INDEX "idx_conversations_project_path" ON "conversations" ("workspace_id","project_path");--> statement-breakpoint
CREATE INDEX "idx_conversations_updated_at" ON "conversations" ("workspace_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_conversations_created_at" ON "conversations" ("workspace_id",coalesce("created_at", '-infinity'::timestamptz),"id");--> statement-breakpoint
CREATE INDEX "idx_conversations_top_level_updated" ON "conversations" ("workspace_id","updated_at","id") WHERE "parent_conversation_id" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_conversations_search" ON "conversations" USING gin (to_tsvector('simple', translate(coalesce("title", '') || ' ' || coalesce("name", '') || ' ' || coalesce("summary", '') || ' ' || coalesce("project_path", ''), '!"#$%&''()*+,-./:;<=>?@[\]^_`{|}~ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĐĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦĨĩĪīĬĭĮįİĲĴĵĶķĹĺĻļĽľĿŁŃńŅņŇňŊŌōŎŏŐőŒŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŦŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžſƁƂƄƆƇƉƊƋƎƏƐƑƓƔƖƗƘƜƝƟƠơƢƤƦƧƩƬƮƯưƱƲƳƵƷƸƼǄǅǇǈǊǋǍǎǏǐǑǒǓǔǕǗǙǛǞǠǢǤǦǧǨǩǪǫǬǮǰǱǲǴǵǶǷǸǹǺǼǾȀȁȂȃȄȅȆȇȈȉȊȋȌȍȎȏȐȑȒȓȔȕȖȗȘșȚțȜȞȟȠȢȤȦȧȨȩȪȬȮȯȰȲȳȺȻȽȾɁɃɄɅɆɈɊɌɎ', '                                aaaaaaæceeeeiiiiðnoooooøuuuuyþaaaaaaceeeeiiiinooooouuuuyyaaaaaaccccccccddđeeeeeeeeeegggggggghhħiiiiiiiiiĳjjkkllllllŀłnnnnnnŋooooooœrrrrrrssssssssttttŧuuuuuuuuuuuuwwyyyzzzzzzsɓƃƅɔƈɖɗƌǝəɛƒɠɣɩɨƙɯɲɵooƣƥʀƨʃƭʈuuʊʋƴƶʒƹƽǆǆǉǉǌǌaaiioouuǖǘǚǜǟǡǣǥggkkooǭǯjǳǳggƕƿnnǻǽǿaaaaeeeeiiiioooorrrruuuussttȝhhƞȣȥaaeeȫȭooȱyyⱥȼƚⱦɂƀʉʌɇɉɋɍɏ')));--> statement-breakpoint
CREATE INDEX "counted_limits_due_idx" ON "counted_limits" ("due");--> statement-breakpoint
CREATE INDEX "counted_limits_scope_due_idx" ON "counted_limits" ("scope","due");--> statement-breakpoint
CREATE INDEX "idx_credential_placements_pending" ON "credential_placements" ("workspace_id","machine_id","credential_id","kind") WHERE "state" = 'removal-pending';--> statement-breakpoint
CREATE UNIQUE INDEX "credential_sign_in_attempts_open" ON "credential_sign_in_attempts" ("workspace_id","credential_id") WHERE "state" IN ('ensuring-home', 'waiting-for-person', 'waiting-for-login-report');--> statement-breakpoint
CREATE INDEX "idx_credential_sign_in_attempts_session" ON "credential_sign_in_attempts" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_credential_sign_in_attempts_home" ON "credential_sign_in_attempts" ("workspace_id","machine_id","home_id");--> statement-breakpoint
CREATE INDEX "idx_credentials_owner" ON "credentials" ("workspace_id","owner_user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_credentials_identity" ON "credentials" ("workspace_id","owner_user_id","type","identity_fingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "credentials_legacy_id" ON "credentials" ("workspace_id","legacy_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credentials_owner_legacy_key" ON "credentials" ("workspace_id","owner_user_id","legacy_key");--> statement-breakpoint
CREATE INDEX "idx_credentials_expiry" ON "credentials" ("workspace_id","expires_at") WHERE "expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_effects_status_deadline" ON "effects" ("workspace_id","status","deadline_at" NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_effects_status_finished" ON "effects" ("workspace_id","status","finished_at");--> statement-breakpoint
CREATE INDEX "idx_effects_tombstones" ON "effects" ("workspace_id","deleted_at") WHERE "deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_effects_target" ON "effects" ("workspace_id","target_kind","target_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_effects_kind_target" ON "effects" ("workspace_id","kind","target_kind","target_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_effects_awaiting" ON "effects" ("workspace_id","kind","created_at") WHERE decision = 'awaiting';--> statement-breakpoint
CREATE INDEX "idx_effects_unpublished" ON "effects" ("workspace_id","revision") WHERE revision = 0;--> statement-breakpoint
CREATE INDEX "idx_effects_machine" ON "effects" ("workspace_id","machine_id","created_at") WHERE machine_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "grants_machine_custodian" ON "grants" ("workspace_id","resource_id") WHERE "resource_kind" = 'machine' AND "custody" = true;--> statement-breakpoint
CREATE INDEX "idx_grants_grantee" ON "grants" ("workspace_id","grantee");--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE INDEX "account_providerId_idx" ON "account" ("provider_id");--> statement-breakpoint
CREATE INDEX "identity_invitation_member_idx" ON "identity_invitation" ("workspace_id","member_id");--> statement-breakpoint
CREATE INDEX "identity_invitation_expires_idx" ON "identity_invitation" ("expires_at");--> statement-breakpoint
CREATE INDEX "identity_invitation_workspace_expires_idx" ON "identity_invitation" ("workspace_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "identity_membership_live_account_idx" ON "identity_membership" ("workspace_id","account_id") WHERE account_id is not null and status in ('active', 'disabled');--> statement-breakpoint
CREATE INDEX "identity_membership_account_idx" ON "identity_membership" ("account_id");--> statement-breakpoint
CREATE INDEX "identity_membership_version_idx" ON "identity_membership" ("workspace_id","version");--> statement-breakpoint
CREATE INDEX "identity_one_time_code_expires_idx" ON "identity_one_time_code" ("expires_at");--> statement-breakpoint
CREATE INDEX "identity_one_time_code_challenge_idx" ON "identity_one_time_code" ("receiver_challenge");--> statement-breakpoint
CREATE INDEX "identity_one_time_code_account_idx" ON "identity_one_time_code" ("account_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "session_source_sign_in_idx" ON "session" ("source_sign_in_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
CREATE INDEX "idx_issue_comments_issue_time" ON "issue_comments" ("workspace_id","issue_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_issue_deps_to_from" ON "issue_deps" ("workspace_id","to_id","from_id","type");--> statement-breakpoint
CREATE INDEX "idx_issue_deps_from" ON "issue_deps" ("workspace_id","from_id");--> statement-breakpoint
CREATE INDEX "idx_issue_labels_label_id" ON "issue_labels" ("workspace_id","label_id");--> statement-breakpoint
CREATE INDEX "idx_issue_messages_issue_time" ON "issue_messages" ("workspace_id","issue_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_issue_panel_artifacts_order" ON "issue_panel_artifacts" ("workspace_id","issue_id","position","id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_issue_panel_artifacts_path" ON "issue_panel_artifacts" ("workspace_id","issue_id","path");--> statement-breakpoint
CREATE INDEX "idx_issue_panel_artifacts_file" ON "issue_panel_artifacts" ("workspace_id","issue_id","artifact_id");--> statement-breakpoint
CREATE INDEX "idx_issue_panel_deferred_order" ON "issue_panel_deferred" ("workspace_id","issue_id","position","id");--> statement-breakpoint
CREATE INDEX "idx_issue_panel_todos_order" ON "issue_panel_todos" ("workspace_id","issue_id","position","id");--> statement-breakpoint
CREATE INDEX "idx_issue_text_revisions_issue_field" ON "issue_text_revisions" ("workspace_id","issue_id","field","id");--> statement-breakpoint
CREATE INDEX "idx_issue_user_state_issue" ON "issue_user_state" ("workspace_id","issue_id");--> statement-breakpoint
CREATE INDEX "idx_issues_tombstones" ON "issues" ("workspace_id","deleted_at") WHERE "deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_issues_closed_projection" ON "issues" ("workspace_id","id","stage","closed_reason","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_issues_repo_id_seq" ON "issues" ("workspace_id","repo_id" NULLS FIRST,"seq");--> statement-breakpoint
CREATE INDEX "idx_issues_children" ON "issues" ("workspace_id","parent_id") WHERE "parent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_issues_started_by" ON "issues" ("workspace_id","started_by_session") WHERE "started_by_session" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_issues_seq" ON "issues" ("workspace_id","seq","repo_path","id");--> statement-breakpoint
CREATE INDEX "idx_issues_repo" ON "issues" ("workspace_id","repo_path");--> statement-breakpoint
CREATE INDEX "idx_issues_stage_updated" ON "issues" ("workspace_id","stage","updated_at" desc,"id");--> statement-breakpoint
CREATE INDEX "idx_issues_updated" ON "issues" ("workspace_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_issues_worktree" ON "issues" ("workspace_id","worktree_path") WHERE "worktree_path" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_issues_worktree_folded" ON "issues" ("workspace_id",lower(replace("worktree_path", '/', '\'))) WHERE "worktree_path" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_issues_superseded_by" ON "issues" ("workspace_id","superseded_by") WHERE "superseded_by" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_issues_duplicate_of" ON "issues" ("workspace_id","duplicate_of") WHERE "duplicate_of" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_issues_agent_profile" ON "issues" ("workspace_id","agent_profile_id") WHERE "agent_profile_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_jobs_due" ON "jobs" ("lane","due_at" NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_jobs_due_workspace" ON "jobs" ("lane","workspace_id","due_at" NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_jobs_parked" ON "jobs" ("kind","parked_at") WHERE parked_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_jobs_lifecycle_due" ON "jobs" ("kind","due_at") WHERE parked_at IS NULL AND due_at IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_labels_name_nocase" ON "labels" ("workspace_id",lower("name"));--> statement-breakpoint
CREATE INDEX "idx_lock_waiters_session" ON "lock_waiters" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_lock_waiters_lock" ON "lock_waiters" ("workspace_id","repo_id","name","id");--> statement-breakpoint
CREATE INDEX "idx_locks_expires" ON "locks" ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "idx_locks_holder_session" ON "locks" ("workspace_id","holder_session_id");--> statement-breakpoint
CREATE INDEX "idx_machine_command_files_key" ON "machine_command_files" ("workspace_id","storage_key");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_machine_commands_seq" ON "machine_commands" ("workspace_id","machine_id","seq");--> statement-breakpoint
CREATE INDEX "idx_machine_commands_machine_state" ON "machine_commands" ("workspace_id","machine_id","state","seq");--> statement-breakpoint
CREATE INDEX "idx_machine_commands_state_start_by" ON "machine_commands" ("workspace_id","state","start_by");--> statement-breakpoint
CREATE INDEX "idx_machine_commands_state_ended" ON "machine_commands" ("workspace_id","state","ended_at");--> statement-breakpoint
CREATE INDEX "idx_machine_commands_partition_kind" ON "machine_commands" ("workspace_id","partition_key","kind","created_at");--> statement-breakpoint
CREATE INDEX "idx_machine_moves_ended" ON "machine_moves" ("workspace_id","updated_at","id") WHERE "outcome" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "machine_moves_open_session" ON "machine_moves" ("workspace_id","session_id") WHERE "outcome" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_machine_pairing_codes_expiry" ON "machine_pairing_codes" ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "idx_machine_reports_parked_kind_order" ON "machine_reports_parked" ("workspace_id","kind","machine_id","epoch","seq");--> statement-breakpoint
CREATE INDEX "idx_maintenance_commands_applied_at" ON "maintenance_commands" ("workspace_id","applied_at","job_kind","run_key");--> statement-breakpoint
CREATE INDEX "idx_memory_fact_evidence_fact" ON "memory_fact_evidence" ("workspace_id","fact_id","at");--> statement-breakpoint
CREATE INDEX "idx_memory_fact_evidence_session" ON "memory_fact_evidence" ("workspace_id","session_id","at_ms");--> statement-breakpoint
CREATE INDEX "idx_memory_facts_owner" ON "memory_facts" ("workspace_id","owner_user_id","scope","bot_id","tier","fades_at_ms");--> statement-breakpoint
CREATE INDEX "idx_memory_facts_owner_id" ON "memory_facts" ("workspace_id","owner_user_id","id");--> statement-breakpoint
CREATE INDEX "idx_memory_facts_normalized" ON "memory_facts" ("workspace_id","owner_user_id","normalized");--> statement-breakpoint
CREATE INDEX "idx_memory_facts_created" ON "memory_facts" ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_message_reads_session" ON "message_reads" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_messages_delivered_to_time" ON "messages" ("workspace_id","delivered_to","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_messages_open_chat" ON "messages" ("workspace_id","created_at") WHERE "from_kind" = 'operator' AND "to_kind" = 'session' AND "notice_dismissed_at" IS NULL AND "delivery_status" NOT IN ('confirmed', 'cancelled');--> statement-breakpoint
CREATE INDEX "idx_messages_from_session_time" ON "messages" ("workspace_id","from_session","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_messages_from_issue" ON "messages" ("workspace_id","from_issue","created_at","id") WHERE "from_issue" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_messages_recipient_time" ON "messages" ("workspace_id","to_kind","to_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_messages_reply" ON "messages" ("workspace_id","in_reply_to","kind") WHERE "in_reply_to" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_messages_thread" ON "messages" ("workspace_id","thread_id");--> statement-breakpoint
CREATE INDEX "idx_messages_recipient_delivery" ON "messages" ("workspace_id","to_kind","to_id","delivery_status","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_messages_delivery_order" ON "messages" ("workspace_id","delivery_status","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_messages_delivery_expiry_explicit" ON "messages" ("workspace_id","delivery_status","expires_at" NULLS FIRST,"id");--> statement-breakpoint
CREATE INDEX "idx_messages_delivery_expiry_implicit" ON "messages" ("workspace_id","delivery_status","lifecycle","expires_at","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_messages_recipient_no_id" ON "messages" ("workspace_id","to_kind","created_at","id") WHERE "to_id" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_native_login_attempts_session" ON "native_login_attempts" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_native_login_attempts_machine" ON "native_login_attempts" ("workspace_id","machine_id");--> statement-breakpoint
CREATE UNIQUE INDEX "notices_open_dedupe" ON "notices" ("workspace_id","recipient_user_id","dedupe_key") WHERE "resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_notices_dedupe_key" ON "notices" ("workspace_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "idx_notices_open" ON "notices" ("workspace_id","resolved_at","id");--> statement-breakpoint
CREATE INDEX "idx_notices_recipient_open" ON "notices" ("workspace_id","recipient_user_id","resolved_at","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_notification_facts_issue" ON "notification_facts" ("workspace_id","issue_id");--> statement-breakpoint
CREATE INDEX "idx_notification_facts_expires" ON "notification_facts" ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "idx_operations_group_state" ON "operations" ("workspace_id","exclusion_group","state");--> statement-breakpoint
CREATE INDEX "idx_operations_kind_created" ON "operations" ("workspace_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "idx_pending_interactions_session_time" ON "pending_interactions" ("workspace_id","session_id","asked_at","id");--> statement-breakpoint
CREATE INDEX "idx_pending_interactions_open" ON "pending_interactions" ("workspace_id","status","asked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_pending_interactions_fingerprint" ON "pending_interactions" ("workspace_id","session_id","fingerprint") WHERE status = 'asked';--> statement-breakpoint
CREATE INDEX "idx_pending_uploads_created" ON "pending_uploads" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_pending_uploads_claimed" ON "pending_uploads" ("workspace_id","claimed_issue_id");--> statement-breakpoint
CREATE INDEX "idx_pending_uploads_file" ON "pending_uploads" ("workspace_id","claimed_issue_id","claimed_artifact_id");--> statement-breakpoint
CREATE INDEX "idx_pins_target" ON "pins" ("workspace_id","kind","id");--> statement-breakpoint
CREATE INDEX "idx_podium_events_repo" ON "podium_events" ("workspace_id","repo_path");--> statement-breakpoint
CREATE INDEX "idx_podium_events_kind" ON "podium_events" ("workspace_id","kind");--> statement-breakpoint
CREATE INDEX "idx_podium_events_subject" ON "podium_events" ("workspace_id","subject");--> statement-breakpoint
CREATE INDEX "idx_podium_events_kind_subject_ts" ON "podium_events" ("workspace_id","kind","subject","ts");--> statement-breakpoint
CREATE INDEX "idx_podium_events_kind_subject_id" ON "podium_events" ("workspace_id","kind","subject","id");--> statement-breakpoint
CREATE INDEX "idx_podium_events_ts" ON "podium_events" ("workspace_id","ts","id");--> statement-breakpoint
CREATE INDEX "queued_messages_session" ON "queued_messages" ("workspace_id","session_id","queue_order");--> statement-breakpoint
CREATE INDEX "idx_quota_windows_series" ON "quota_windows" ("workspace_id","account_key","window_key","resets_at_ms");--> statement-breakpoint
CREATE INDEX "idx_quota_windows_owner" ON "quota_windows" ("workspace_id","owner_user_id","account_key","window_key","resets_at_ms");--> statement-breakpoint
CREATE INDEX "idx_quota_windows_resets" ON "quota_windows" ("workspace_id","resets_at_ms");--> statement-breakpoint
CREATE INDEX "idx_session_activity_saved" ON "session_activity" ("workspace_id","saved_at");--> statement-breakpoint
CREATE INDEX "idx_session_parking_facts_machine" ON "session_parking_facts" ("workspace_id","machine_id","session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_session_tool_tokens_hash" ON "session_tool_tokens" ("workspace_id","token_hash");--> statement-breakpoint
CREATE INDEX "idx_session_user_state_session" ON "session_user_state" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_sessions_deleted_by_issue" ON "sessions" ("workspace_id","deleted_by_issue_id");--> statement-breakpoint
CREATE INDEX "idx_sessions_lifecycle_pending" ON "sessions" ("workspace_id","machine_id") WHERE "revision" > "observed_revision" AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_sessions_tombstones" ON "sessions" ("workspace_id","deleted_at") WHERE "deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_sessions_resume_machine" ON "sessions" ("workspace_id","resume_value","machine_id");--> statement-breakpoint
CREATE INDEX "idx_sessions_issue" ON "sessions" ("workspace_id","issue_id");--> statement-breakpoint
CREATE INDEX "idx_sessions_ref_issue" ON "sessions" ("workspace_id","ref_issue_id") WHERE "ref_issue_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_sessions_machine" ON "sessions" ("workspace_id","machine_id");--> statement-breakpoint
CREATE INDEX "idx_sessions_cwd" ON "sessions" ("workspace_id","cwd");--> statement-breakpoint
CREATE INDEX "idx_sessions_cwd_folded" ON "sessions" ("workspace_id",lower(replace("cwd", '/', '\')));--> statement-breakpoint
CREATE INDEX "idx_sessions_spawned_by" ON "sessions" ("workspace_id","spawned_by");--> statement-breakpoint
CREATE INDEX "idx_sessions_ref_draft" ON "sessions" ("workspace_id","ref_draft");--> statement-breakpoint
CREATE INDEX "idx_sessions_refless_place" ON "sessions" ("workspace_id","machine_id","cwd") WHERE "ref_issue_id" IS NULL AND "ref_draft" IS NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_sessions_refless_issue" ON "sessions" ("workspace_id","issue_id") WHERE "ref_issue_id" IS NULL AND "ref_draft" IS NULL AND "deleted_at" IS NULL AND "issue_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_sessions_status" ON "sessions" ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "idx_sessions_last_active" ON "sessions" ("workspace_id","last_active_at");--> statement-breakpoint
CREATE INDEX "idx_sessions_issue_archived" ON "sessions" ("workspace_id","issue_id","archived");--> statement-breakpoint
CREATE INDEX "idx_sessions_asking" ON "sessions" ("workspace_id","asks_user") WHERE "asks_user" = true;--> statement-breakpoint
CREATE INDEX "idx_sessions_credential" ON "sessions" ("workspace_id","credential_id") WHERE "credential_id" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_sessions_stopping" ON "sessions" ("workspace_id") WHERE "stopping_json" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "settings_audit_events_command" ON "settings_audit_events" ("workspace_id","command","id");--> statement-breakpoint
CREATE INDEX "settings_audit_events_person" ON "settings_audit_events" ("workspace_id","on_behalf_of","id");--> statement-breakpoint
CREATE INDEX "settings_audit_events_result" ON "settings_audit_events" ("workspace_id","outcome","id");--> statement-breakpoint
CREATE INDEX "settings_audit_events_created" ON "settings_audit_events" ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_snoozes_session" ON "snoozes" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_subscriptions_subscriber_event" ON "subscriptions" ("workspace_id","subscriber_id","source_kind","event");--> statement-breakpoint
CREATE INDEX "idx_subscriptions_match" ON "subscriptions" ("workspace_id","event","source_kind","source_ref");--> statement-breakpoint
CREATE INDEX "idx_subscriptions_created" ON "subscriptions" ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_transcript_costs_issue" ON "transcript_costs" ("workspace_id","issue_id");--> statement-breakpoint
CREATE INDEX "idx_transcript_costs_session" ON "transcript_costs" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_transcript_text_segment" ON "transcript_text" ("workspace_id","machine_id","native_id","id");--> statement-breakpoint
CREATE INDEX "idx_transcript_text_search" ON "transcript_text" USING gin ("search");--> statement-breakpoint
CREATE INDEX "idx_user_dock_shell_session" ON "user_dock_shell" ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_user_dock_shell_worktree" ON "user_dock_shell" ("workspace_id","worktree_key");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_unique" ON "users" ("workspace_id",lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "users_account_id_unique" ON "users" ("workspace_id","account_id");--> statement-breakpoint
CREATE INDEX "workflow_events_run" ON "workflow_events" ("workspace_id","run_id","id");--> statement-breakpoint
CREATE INDEX "workflow_events_workflow" ON "workflow_events" ("workspace_id","workflow_id","id");--> statement-breakpoint
CREATE INDEX "workflow_revisions_workflow" ON "workflow_revisions" ("workspace_id","workflow_id","version");--> statement-breakpoint
CREATE INDEX "workflow_run_steps_assignee" ON "workflow_run_steps" ("workspace_id","assigned_session_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_runs_one_live_subject" ON "workflow_runs" ("workspace_id","subject_kind","subject_id") WHERE "status" IN ('active', 'blocked');--> statement-breakpoint
CREATE INDEX "workflow_runs_coordinator" ON "workflow_runs" ("workspace_id","coordinator_session_id","started_at" desc);--> statement-breakpoint
CREATE INDEX "workflow_runs_status" ON "workflow_runs" ("workspace_id","status","started_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_subject" ON "workflow_runs" ("workspace_id","subject_kind","subject_id","started_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_started" ON "workflow_runs" ("workspace_id","started_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_scope_name_active" ON "workflows" ("workspace_id","scope",COALESCE("scope_ref", ''),"name") WHERE "archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_workspace_state_blobs_due" ON "workspace_state" ("deleted_at") WHERE deleted_at IS NOT NULL AND blobs_removed_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_workspace_suspensions_figures" ON "workspace_suspensions" ("kind","level");--> statement-breakpoint
ALTER TABLE "account_machine_sends" ADD CONSTRAINT "fk_account_machine_sends_account_id_accounts_id_fk" FOREIGN KEY ("workspace_id","account_id") REFERENCES "accounts"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "fk_automation_runs_automation_id_automations_id_fk" FOREIGN KEY ("workspace_id","automation_id") REFERENCES "automations"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD CONSTRAINT "fk_cloud_machines_machine_id_machines_id_fk" FOREIGN KEY ("workspace_id","machine_id") REFERENCES "machines"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "credential_machines" ADD CONSTRAINT "fk_credential_machines_credential_id_credentials_id_fk" FOREIGN KEY ("workspace_id","credential_id") REFERENCES "credentials"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "credential_placements" ADD CONSTRAINT "fk_credential_placements_credential_id_credentials_id_fk" FOREIGN KEY ("workspace_id","credential_id") REFERENCES "credentials"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "credential_secrets" ADD CONSTRAINT "fk_credential_secrets_credential_id_credentials_id_fk" FOREIGN KEY ("workspace_id","credential_id") REFERENCES "credentials"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "identity_membership" ADD CONSTRAINT "identity_membership_account_id_user_id_fkey" FOREIGN KEY ("account_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "identity_one_time_code" ADD CONSTRAINT "identity_one_time_code_account_id_user_id_fkey" FOREIGN KEY ("account_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_source_sign_in_id_session_id_fkey" FOREIGN KEY ("source_sign_in_id") REFERENCES "session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD CONSTRAINT "fk_issue_comments_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_deps" ADD CONSTRAINT "fk_issue_deps_from_id_issues_id_fk" FOREIGN KEY ("workspace_id","from_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_deps" ADD CONSTRAINT "fk_issue_deps_to_id_issues_id_fk" FOREIGN KEY ("workspace_id","to_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_git_states" ADD CONSTRAINT "fk_issue_git_states_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_labels" ADD CONSTRAINT "fk_issue_labels_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_labels" ADD CONSTRAINT "fk_issue_labels_label_id_labels_id_fk" FOREIGN KEY ("workspace_id","label_id") REFERENCES "labels"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_messages" ADD CONSTRAINT "fk_issue_messages_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_panel_artifacts" ADD CONSTRAINT "fk_issue_panel_artifacts_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_panel_deferred" ADD CONSTRAINT "fk_issue_panel_deferred_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_panel_states" ADD CONSTRAINT "fk_issue_panel_states_id_issues_id_fk" FOREIGN KEY ("workspace_id","id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_panel_todos" ADD CONSTRAINT "fk_issue_panel_todos_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_text_revisions" ADD CONSTRAINT "fk_issue_text_revisions_issue_id_issues_id_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "issues"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "fk_issues_parent_id_issues_id_fk" FOREIGN KEY ("workspace_id","parent_id") REFERENCES "issues"("workspace_id","id") ON DELETE SET NULL ("parent_id");--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "fk_issues_superseded_by_issues_id_fk" FOREIGN KEY ("workspace_id","superseded_by") REFERENCES "issues"("workspace_id","id") ON DELETE SET NULL ("superseded_by");--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "fk_issues_duplicate_of_issues_id_fk" FOREIGN KEY ("workspace_id","duplicate_of") REFERENCES "issues"("workspace_id","id") ON DELETE SET NULL ("duplicate_of");--> statement-breakpoint
ALTER TABLE "session_observation_rebinds" ADD CONSTRAINT "session_observation_rebinds_session_id_fk" FOREIGN KEY ("workspace_id","session_id") REFERENCES "session_observation_checkpoints"("workspace_id","session_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sync_capture" ADD CONSTRAINT "fk_sync_capture_undrained_sync_capture_guard_id_fk" FOREIGN KEY ("undrained") REFERENCES "sync_capture_guard"("id") DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "workflow_bindings" ADD CONSTRAINT "fk_workflow_bindings_revision_id_workflow_revisions_id_fk" FOREIGN KEY ("workspace_id","revision_id") REFERENCES "workflow_revisions"("workspace_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_revisions" ADD CONSTRAINT "fk_workflow_revisions_workflow_id_workflows_id_fk" FOREIGN KEY ("workspace_id","workflow_id") REFERENCES "workflows"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_run_steps" ADD CONSTRAINT "fk_workflow_run_steps_run_id_workflow_runs_id_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "workflow_runs"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "fk_workflow_runs_revision_id_workflow_revisions_id_fk" FOREIGN KEY ("workspace_id","revision_id") REFERENCES "workflow_revisions"("workspace_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "fk_workflow_runs_supersedes_run_id_workflow_runs_id_fk" FOREIGN KEY ("workspace_id","supersedes_run_id") REFERENCES "workflow_runs"("workspace_id","id") ON DELETE SET NULL ("supersedes_run_id");--> statement-breakpoint
CREATE FUNCTION schedule_counted_limit_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.due IS NULL THEN RETURN NEW; END IF;
        IF TG_OP = 'UPDATE' THEN
          IF NEW.due IS NOT DISTINCT FROM OLD.due THEN RETURN NEW; END IF;
        END IF;
        INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, revision, attempt, created_at, updated_at)
    VALUES ('', 'limits.expire', NEW.scope, 'worker', NEW.due, 1, 0, (floor(extract(epoch from statement_timestamp()) * 1000))::bigint, (floor(extract(epoch from statement_timestamp()) * 1000))::bigint)
    ON CONFLICT (workspace_id, kind, job_key) DO UPDATE SET
      due_at = CASE WHEN jobs.holder IS NOT NULL THEN jobs.due_at
        WHEN jobs.due_at IS NULL THEN excluded.due_at
        ELSE LEAST(jobs.due_at, excluded.due_at) END,
      pending_due_at = CASE WHEN jobs.holder IS NULL THEN jobs.pending_due_at
        WHEN jobs.pending_due_at IS NULL THEN excluded.due_at
        ELSE LEAST(jobs.pending_due_at, excluded.due_at) END,
      revision = jobs.revision + 1,
      attempt = CASE WHEN jobs.parked_at IS NOT NULL THEN 0 ELSE jobs.attempt END,
      last_error = CASE WHEN jobs.parked_at IS NOT NULL THEN NULL ELSE jobs.last_error END,
      parked_at = NULL,
      updated_at = excluded.updated_at;
        RETURN NEW;
      END;
    $$;--> statement-breakpoint
CREATE TRIGGER counted_limits_expiry AFTER INSERT OR UPDATE OF due ON counted_limits
      FOR EACH ROW EXECUTE FUNCTION schedule_counted_limit_expiry();--> statement-breakpoint
-- Every existing workspace gets the sparse recurring retention jobs. The other
-- rows name an existing reason; each handler rechecks it and its deadline.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT sync_feed.workspace_id, kinds.kind, '', 'worker', 0, 0, 0
FROM sync_feed,
 (SELECT 'housekeeping.event-log-prune' AS kind
  UNION ALL SELECT 'housekeeping.change-log-prune'
  UNION ALL SELECT 'housekeeping.maintenance-commands-prune'
  UNION ALL SELECT 'housekeeping.applied-mutations-prune') AS kinds
WHERE true ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.projector-lag', '', 'machine-link', 0, 0, 0
FROM sync_feed WHERE true ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'housekeeping.message-expiry', '', 'worker', 0, 0, 0
FROM messages WHERE delivery_status = 'stored' AND (expires_at IS NOT NULL OR lifecycle = 'wait')
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'housekeeping.queued-messages-expiry', session_id, 'worker', 0, 0, 0
FROM queued_messages WHERE true ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.automation-fires', id, 'machine-link', 0, 0, 0
FROM automations WHERE enabled AND next_run_at IS NOT NULL ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.issue-auto-archive', id, 'machine-link', 0, 0, 0
FROM issues WHERE NOT archived AND deleted_at IS NULL AND (stage = 'done' OR closed_reason IS NOT NULL)
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.session-auto-archive', id, 'machine-link', 0, 0, 0
FROM sessions WHERE NOT archived AND stopped_at IS NOT NULL ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.worktree-gc', id, 'machine-link', 0, 0, 0
FROM issues WHERE worktree_path IS NOT NULL AND closed_at IS NOT NULL ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.connect-scans', id, 'machine-link', 0, 0, 0
FROM machines WHERE revoked_at IS NULL ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'housekeeping.steward-poll', '', 'machine-link', 0, 0, 0
FROM podium_events WHERE true ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM maintenance_commands WHERE job_kind NOT IN ('worktree-gc', 'connect-scan');--> statement-breakpoint
-- Preserve the prior steward activation watermark so an upgrade cannot skip pending events.
UPDATE steward_state SET key = 'background-worker-ownership-v1' WHERE key = 'janitor-ownership-v1';--> statement-breakpoint
-- Saved schedules keep their due times, holds and retry state.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker' WHERE kind = 'housekeeping.automation-fires' AND lane = 'machine-link';--> statement-breakpoint
-- Saved scans and reminders keep their deadlines, holds and retry state.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker'
WHERE lane = 'machine-link' AND kind IN ('housekeeping.connect-scans', 'housekeeping.steward-poll');--> statement-breakpoint
-- Preserve deadlines, holds and retries for all workspaces.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker'
WHERE lane = 'machine-link' AND kind IN (
  'housekeeping.issue-auto-archive', 'housekeeping.session-auto-archive', 'issues.finish-landing'
);--> statement-breakpoint
-- Preserve due times, holds, attempts and pending schedules for every workspace.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker'
WHERE lane = 'machine-link' AND kind = 'operations.cleanup';--> statement-breakpoint
-- Existing timer reasons. Portable SQL also appended to the unfrozen Postgres baseline.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'credentials.expiry', id, 'worker', 0, 0, 0 FROM credentials
WHERE expires_at IS NOT NULL AND status <> 'revoked'
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.pending-upload-expiry', '', 'worker', MIN(created_at) + 86400000, 0, 0
FROM pending_uploads WHERE true GROUP BY workspace_id
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.artifact-upload-expiry', '', 'worker', MIN(created_at) + 86400000, 0, 0
FROM artifact_uploads WHERE true GROUP BY workspace_id
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.orphan-audit', '', 'worker', 0, 0, 0 FROM (
  SELECT workspace_id FROM pending_uploads UNION SELECT workspace_id FROM artifact_uploads
  UNION SELECT workspace_id FROM issue_panel_artifacts
  UNION SELECT workspace_id FROM conversation_segments WHERE mirrored_bytes > 0
  UNION SELECT workspace_id FROM conversation_segment_incarnations WHERE mirrored_bytes > 0
) AS stored_files WHERE true
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT invitation.workspace_id, 'identity.invitation-expiry', '', 'worker', 0, 0, 0
FROM identity_invitation AS invitation JOIN sync_feed AS feed ON feed.workspace_id = invitation.workspace_id
WHERE true GROUP BY invitation.workspace_id
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT '', 'identity.code-expiry', '', 'worker', 0, 0, 0 WHERE EXISTS (SELECT 1 FROM identity_one_time_code)
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;--> statement-breakpoint
-- Existing history must be retained without waiting for another quota sample.
-- reactions: none, because quota_windows and jobs build no synced record.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'quota-history.prune', '', 'worker', 0, 0, 0
FROM quota_windows
WHERE true
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Stored-file discovery. Run ONCE for every existing workspace, including those
-- with no surviving file-reference rows. The job lists each storage root in
-- bounded pages and retires when empty; later writes create their own daily row.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.orphan-audit', '', 'worker', 0, 0, 0
FROM sync_feed WHERE true ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;