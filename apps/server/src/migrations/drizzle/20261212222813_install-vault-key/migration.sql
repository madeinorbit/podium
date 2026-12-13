CREATE TABLE `install_vault_key` (
	`id` integer,
	`key_id` text NOT NULL,
	`wrapped_data_key` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `install_vault_key_pk` PRIMARY KEY(`id`),
	CONSTRAINT "install_vault_key_one_row" CHECK(id = 1)
);
