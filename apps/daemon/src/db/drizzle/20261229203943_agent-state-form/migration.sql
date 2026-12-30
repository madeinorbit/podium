ALTER TABLE `session_agent_state` ADD `agent_state` text;
--> statement-breakpoint
-- POD-9448, THE UPDATE PATH: a session's agent state is reported as `AgentState` now, and what was
-- last reported lies in `report_values`. A report in the old form that still waited cannot be sent
-- any more (the server refuses it), so it goes. At its start the daemon reports the state of each
-- session it holds once, as replayed.
UPDATE `session_agent_state` SET `reported_state` = NULL;
--> statement-breakpoint
DELETE FROM `reports` WHERE `type` = 'sessionAgentState';
