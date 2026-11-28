-- Star / unstar support for files and folders
ALTER TABLE `files` ADD COLUMN `starred_at` DATETIME(3) NULL;
ALTER TABLE `folders` ADD COLUMN `starred_at` DATETIME(3) NULL;
