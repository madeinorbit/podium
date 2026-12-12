CREATE TABLE `schema_floor` (
	`id` integer,
	`floor` integer NOT NULL,
	CONSTRAINT `schema_floor_pk` PRIMARY KEY(`id`),
	CONSTRAINT "schema_floor_one_row" CHECK(id = 1)
);
