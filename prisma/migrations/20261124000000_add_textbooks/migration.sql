CREATE TABLE "textbooks" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "title" VARCHAR(255) NOT NULL,
    "description" VARCHAR(2000) NOT NULL DEFAULT '',
    "object_key" VARCHAR(500) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "file_size" INTEGER NOT NULL,
    "is_published" BOOLEAN NOT NULL DEFAULT false,
    "upload_completed_at" TIMESTAMP(3),
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "textbooks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "textbooks_file_size_check" CHECK ("file_size" > 0 AND "file_size" <= 52428800),
    CONSTRAINT "textbooks_publication_check" CHECK (NOT "is_published" OR "upload_completed_at" IS NOT NULL)
);
CREATE UNIQUE INDEX "textbooks_object_key_key" ON "textbooks"("object_key");
CREATE INDEX "textbooks_subject_id_is_published_idx" ON "textbooks"("subject_id", "is_published");
ALTER TABLE "textbooks" ADD CONSTRAINT "textbooks_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "question_sets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "textbooks" ADD CONSTRAINT "textbooks_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "admins"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
