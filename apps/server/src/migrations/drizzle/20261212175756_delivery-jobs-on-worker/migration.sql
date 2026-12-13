-- POD-8471: MAIL DELIVERY MOVES TO THE BACKGROUND WORKER, ONCE.
-- `messages.deliver` ran on lane `machine-link` (flagged `needsMachineLink`), in the machine
-- process that holds the workspace with a daemon link, so a workspace whose machines were all off
-- delivered no mail. It is a lane `worker` kind now, and no runner takes it on the old lane. Every
-- row saved before moves to lane `worker` with everything else kept: its due time, its holder and
-- hold time (a worker claims a held row once that hold runs out), its payload, attempt and parking.
-- reactions: none, because it updates only rows of the jobs table, which no record type reads
UPDATE `jobs` SET `lane` = 'worker'
WHERE `kind` = 'messages.deliver' AND `lane` = 'machine-link';
