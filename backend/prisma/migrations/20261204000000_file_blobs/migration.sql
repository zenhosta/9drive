-- CreateTable
CREATE TABLE `file_blobs` (
    `id` CHAR(36) NOT NULL,
    `file_id` CHAR(36) NOT NULL,
    `part_index` INTEGER NOT NULL DEFAULT 0,
    `byte_offset` BIGINT NOT NULL DEFAULT 0,
    `size_bytes` BIGINT NOT NULL,
    `connected_account_id` CHAR(36) NOT NULL,
    `provider` VARCHAR(32) NOT NULL,
    `provider_file_id` VARCHAR(191) NOT NULL,
    `md5` VARCHAR(64) NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'active',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `file_blobs_connected_account_id_provider_file_id_idx`(`connected_account_id`, `provider_file_id`),
    UNIQUE INDEX `file_blobs_file_id_part_index_connected_account_id_key`(`file_id`, `part_index`, `connected_account_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `file_blobs` ADD CONSTRAINT `file_blobs_file_id_fkey` FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `file_blobs` ADD CONSTRAINT `file_blobs_connected_account_id_fkey` FOREIGN KEY (`connected_account_id`) REFERENCES `connected_accounts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: every existing file is one whole copy at its current location. S3 uploads that never
-- finished still say 'pending' and have no stored object.
INSERT INTO `file_blobs` (`id`, `file_id`, `part_index`, `byte_offset`, `size_bytes`, `connected_account_id`, `provider`, `provider_file_id`, `md5`, `status`, `created_at`, `updated_at`)
SELECT UUID(), `id`, 0, 0, `size_bytes`, `connected_account_id`, `provider`, `provider_file_id`, NULL, 'active', CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `files`
WHERE `provider_file_id` <> 'pending';
