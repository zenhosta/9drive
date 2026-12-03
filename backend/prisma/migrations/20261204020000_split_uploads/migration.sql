-- AlterTable
ALTER TABLE `upload_routing_policies` ADD COLUMN `allow_split` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `upload_sessions` ADD COLUMN `split_upload` JSON NULL;
