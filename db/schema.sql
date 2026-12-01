-- e_season: Sri Lanka Railways season ticket prototype (mock data only)
-- MySQL 8.0.16+ (needed for UUID() defaults and enforced CHECK constraints)

CREATE DATABASE IF NOT EXISTS e_season
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE e_season;

SET FOREIGN_KEY_CHECKS = 0;

-- ========== INSTITUTIONS (government) ==========
CREATE TABLE institutions (
  id             CHAR(36)     NOT NULL DEFAULT (UUID()),
  name           VARCHAR(255) NOT NULL,
  org_auth_code  VARCHAR(100) NOT NULL,   -- Organisation Authentication Code (hash in production)
  official_ref   VARCHAR(100) NULL,       -- official number, e.g. gazette or Treasury reference (optional)
  is_active      TINYINT(1)   NOT NULL DEFAULT 1,
  registered_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_institutions_name (name),
  UNIQUE KEY uq_institutions_code (org_auth_code),
  UNIQUE KEY uq_institutions_ref (official_ref)
) ENGINE=InnoDB;

-- ========== STATIONS ==========
CREATE TABLE stations (
  id                    CHAR(36)     NOT NULL DEFAULT (UUID()),
  name                  VARCHAR(150) NOT NULL,
  line                  VARCHAR(100),               -- Main, Coastal, Kelani Valley, ...
  line_order            SMALLINT     NULL,          -- position along the line (1 = first station); tells which stations lie between two ends
  has_seat_reservation  TINYINT(1)   NOT NULL DEFAULT 0,   -- can verify accounts
  PRIMARY KEY (id),
  UNIQUE KEY uq_stations_name (name)
) ENGINE=InnoDB;

-- ========== STAFF / ADMIN ==========
CREATE TABLE staff_users (
  id              CHAR(36)     NOT NULL DEFAULT (UUID()),
  full_name       VARCHAR(255) NOT NULL,
  email           VARCHAR(255) NOT NULL,
  password_hash   VARCHAR(255) NOT NULL,
  role            ENUM('station_staff','institution_officer','admin') NOT NULL,
  station_id      CHAR(36)     NULL,              -- for station_staff
  institution_id  CHAR(36)     NULL,              -- for institution_officer
  is_active       TINYINT(1)   NOT NULL DEFAULT 1,
  approval_status ENUM('approved','pending','rejected') NOT NULL DEFAULT 'approved', -- officers who register themselves wait for an admin
  rejection_reason TEXT,
  designation     VARCHAR(150) NULL,              -- officers: job title
  employee_no     VARCHAR(100) NULL,              -- officers: institutional ID card / employee number
  phone           VARCHAR(20)  NULL,              -- officers: contact number
  id_card_path    VARCHAR(255) NULL,              -- officers: photo of the institutional ID card; deleted once an admin decides
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_staff_email (email),
  UNIQUE KEY uq_staff_inst_empno (institution_id, employee_no),
  CONSTRAINT fk_staff_station     FOREIGN KEY (station_id)     REFERENCES stations(id),
  CONSTRAINT fk_staff_institution FOREIGN KEY (institution_id) REFERENCES institutions(id),
  CONSTRAINT chk_staff_officer_inst
    CHECK (role <> 'institution_officer' OR institution_id IS NOT NULL)
) ENGINE=InnoDB;

-- ========== PASSENGERS ==========
CREATE TABLE users (
  id                   CHAR(36)     NOT NULL DEFAULT (UUID()),
  passenger_type       ENUM('government','private') NOT NULL,
  full_name            VARCHAR(255) NOT NULL,
  nic_hash             VARCHAR(255) NOT NULL,     -- hash of NIC, never the raw number
  nic_last4            CHAR(4),                   -- optional, for display/support
  phone                VARCHAR(15)  NOT NULL,     -- normalised +947XXXXXXXX
  password_hash        VARCHAR(255) NULL,         -- bcrypt; NULL only for accounts made before passwords existed
  email                VARCHAR(255),
  email_verified_at    DATETIME     NULL,         -- set when the e-mail was confirmed with a code
  date_of_birth        DATE,
  address              TEXT,
  preferred_language   ENUM('en','si','ta') NOT NULL DEFAULT 'en',
  verification_status  ENUM('pending_institution_approval','pending_verification',
                            'verified','rejected') NOT NULL,
  rejection_reason     TEXT,
  consent_given_at     DATETIME     NOT NULL,     -- data-collection consent
  created_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at           DATETIME     NULL,         -- soft delete / account deletion
  is_disabled          TINYINT(1)   NOT NULL DEFAULT 0, -- an admin switched the account off
  disabled_reason      TEXT         NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_nic   (nic_hash),
  UNIQUE KEY uq_users_phone (phone),
  UNIQUE KEY uq_users_email (email),
  CONSTRAINT chk_users_name CHECK (CHAR_LENGTH(full_name) >= 3),
  KEY idx_users_status (verification_status)
) ENGINE=InnoDB;

CREATE TABLE gov_profiles (
  user_id         CHAR(36)     NOT NULL,
  institution_id  CHAR(36)     NOT NULL,
  employee_no     VARCHAR(100),
  designation     VARCHAR(150),
  approved_by     CHAR(36)     NULL,
  approved_at     DATETIME     NULL,
  employment_status ENUM('active','removed') NOT NULL DEFAULT 'active', -- 'removed' = the institution says this person no longer works there
  removed_reason  TEXT,
  removed_at      DATETIME     NULL,
  removed_by      CHAR(36)     NULL,
  PRIMARY KEY (user_id),
  UNIQUE KEY uq_gov_inst_emp (institution_id, employee_no),
  KEY idx_gov_institution (institution_id),
  CONSTRAINT fk_gov_user        FOREIGN KEY (user_id)        REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_gov_institution FOREIGN KEY (institution_id) REFERENCES institutions(id),
  CONSTRAINT fk_gov_approved_by FOREIGN KEY (approved_by)    REFERENCES staff_users(id)
) ENGINE=InnoDB;

-- A government employee asks to change the job details on the profile (designation, employee number)
-- or to move to another institution. The officer of the TARGET institution decides; nobody else sees it.
CREATE TABLE employment_changes (
  id                 CHAR(36)     NOT NULL DEFAULT (UUID()),
  user_id            CHAR(36)     NOT NULL,
  from_institution_id CHAR(36)    NOT NULL,
  to_institution_id  CHAR(36)     NOT NULL,
  new_designation    VARCHAR(150) NULL,           -- NULL = unchanged
  new_employee_no    VARCHAR(100) NULL,           -- NULL = unchanged
  status             ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
  reason             TEXT,
  requested_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_by         CHAR(36)     NULL,
  decided_at         DATETIME     NULL,
  PRIMARY KEY (id),
  KEY idx_empchg_target (to_institution_id, status),
  KEY idx_empchg_user (user_id, status),
  CONSTRAINT fk_empchg_user FOREIGN KEY (user_id)             REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_empchg_from FOREIGN KEY (from_institution_id) REFERENCES institutions(id),
  CONSTRAINT fk_empchg_to   FOREIGN KEY (to_institution_id)   REFERENCES institutions(id),
  CONSTRAINT fk_empchg_by   FOREIGN KEY (decided_by)          REFERENCES staff_users(id)
) ENGINE=InnoDB;

CREATE TABLE private_profiles (
  user_id        CHAR(36)     NOT NULL,
  employer_name  VARCHAR(255),
  PRIMARY KEY (user_id),
  CONSTRAINT fk_private_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE verification_docs (
  id           CHAR(36)     NOT NULL DEFAULT (UUID()),
  user_id      CHAR(36)     NOT NULL,
  doc_type     ENUM('photo','nic_front','nic_back','residence_proof') NOT NULL,
  file_url     VARCHAR(1024) NOT NULL,
  uploaded_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  purge_after  DATETIME     NULL,                 -- delete NIC images once verified
  PRIMARY KEY (id),
  UNIQUE KEY uq_docs_user_type (user_id, doc_type),
  CONSTRAINT fk_docs_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE verification_reviews (
  id           CHAR(36)     NOT NULL DEFAULT (UUID()),
  user_id      CHAR(36)     NOT NULL,
  reviewer_id  CHAR(36)     NOT NULL,
  decision     ENUM('approved','rejected') NOT NULL,
  reason       TEXT,
  reviewed_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT fk_reviews_user     FOREIGN KEY (user_id)     REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_reviewer FOREIGN KEY (reviewer_id) REFERENCES staff_users(id)
) ENGINE=InnoDB;

-- ========== FARES & WINDOWS ==========
CREATE TABLE fares (
  id               CHAR(36)      NOT NULL DEFAULT (UUID()),
  from_station_id  CHAR(36)      NOT NULL,
  to_station_id    CHAR(36)      NOT NULL,
  ticket_class     ENUM('first','second','third') NOT NULL,
  period           ENUM('weekly','monthly','quarterly') NOT NULL,
  passenger_type   ENUM('government','private') NULL,   -- NULL = applies to both
  amount_lkr       DECIMAL(10,2) NOT NULL,
  effective_from   DATE          NOT NULL DEFAULT (CURRENT_DATE),
  PRIMARY KEY (id),
  -- Note: MySQL allows duplicate rows when passenger_type is NULL; check this in app code
  UNIQUE KEY uq_fares (from_station_id, to_station_id, ticket_class, period,
                       passenger_type, effective_from),
  CONSTRAINT fk_fares_from FOREIGN KEY (from_station_id) REFERENCES stations(id),
  CONSTRAINT fk_fares_to   FOREIGN KEY (to_station_id)   REFERENCES stations(id),
  CONSTRAINT chk_fares_stations CHECK (from_station_id <> to_station_id),
  CONSTRAINT chk_fares_amount   CHECK (amount_lkr >= 0)
) ENGINE=InnoDB;

CREATE TABLE application_windows (
  id         CHAR(36) NOT NULL DEFAULT (UUID()),
  month_for  DATE     NOT NULL,                   -- first day of the ticket month
  opens_on   DATE     NOT NULL,
  closes_on  DATE     NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT chk_window_dates CHECK (closes_on >= opens_on)
) ENGINE=InnoDB;

-- ========== APPLICATIONS, PAYMENTS, TICKETS ==========
CREATE TABLE applications (
  id                       CHAR(36)      NOT NULL DEFAULT (UUID()),
  user_id                  CHAR(36)      NOT NULL,
  from_station_id          CHAR(36)      NOT NULL,
  to_station_id            CHAR(36)      NOT NULL,
  ticket_class             ENUM('first','second','third') NOT NULL,
  period                   ENUM('weekly','monthly','quarterly') NOT NULL,
  duration_months          TINYINT       NULL,    -- government: 1-3 months
  start_date               DATE          NOT NULL,
  fare_lkr                 DECIMAL(10,2) NOT NULL,
  status                   ENUM('draft','pending_institution_approval',
                                'approved_awaiting_payment','paid',
                                'rejected','cancelled') NOT NULL DEFAULT 'draft',
  institution_approved_by  CHAR(36)      NULL,
  institution_approved_at  DATETIME      NULL,
  rejection_reason         TEXT,
  created_at               DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_applications_user   (user_id, status),
  KEY idx_applications_status (status),
  CONSTRAINT fk_app_user   FOREIGN KEY (user_id)         REFERENCES users(id),
  CONSTRAINT fk_app_from   FOREIGN KEY (from_station_id) REFERENCES stations(id),
  CONSTRAINT fk_app_to     FOREIGN KEY (to_station_id)   REFERENCES stations(id),
  CONSTRAINT fk_app_inst_approver FOREIGN KEY (institution_approved_by) REFERENCES staff_users(id),
  CONSTRAINT chk_app_stations CHECK (from_station_id <> to_station_id),
  CONSTRAINT chk_app_duration CHECK (duration_months IS NULL OR duration_months BETWEEN 1 AND 3)
) ENGINE=InnoDB;

CREATE TABLE payments (
  id              CHAR(36)      NOT NULL DEFAULT (UUID()),
  application_id  CHAR(36)      NOT NULL,
  amount_lkr      DECIMAL(10,2) NOT NULL,
  status          ENUM('pending','success','failed','refunded') NOT NULL DEFAULT 'pending',
  gateway_ref     VARCHAR(255)  NULL,             -- sandbox token only, never card data
  paid_at         DATETIME      NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payments_ref (gateway_ref),
  KEY idx_payments_application (application_id),
  CONSTRAINT fk_pay_app FOREIGN KEY (application_id) REFERENCES applications(id)
) ENGINE=InnoDB;

CREATE TABLE season_tickets (
  id               CHAR(36)     NOT NULL DEFAULT (UUID()),
  application_id   CHAR(36)     NOT NULL,
  user_id          CHAR(36)     NOT NULL,
  from_station_id  CHAR(36)     NOT NULL,
  to_station_id    CHAR(36)     NOT NULL,
  ticket_class     ENUM('first','second','third') NOT NULL,
  valid_from       DATE         NOT NULL,
  valid_to         DATE         NOT NULL,
  signed_token     TEXT         NOT NULL,         -- signed payload shown as QR code
  status           ENUM('active','expired','revoked') NOT NULL DEFAULT 'active',
  issued_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_reason   TEXT         NULL,         -- why an admin cancelled it
  revoked_at       DATETIME     NULL,
  renewal_reminded_at DATETIME  NULL,         -- when the "ends soon" reminder was sent
  PRIMARY KEY (id),
  UNIQUE KEY uq_tickets_application (application_id),
  KEY idx_tickets_user_valid (user_id, valid_to),
  CONSTRAINT fk_tix_app  FOREIGN KEY (application_id)  REFERENCES applications(id),
  CONSTRAINT fk_tix_user FOREIGN KEY (user_id)         REFERENCES users(id),
  CONSTRAINT fk_tix_from FOREIGN KEY (from_station_id) REFERENCES stations(id),
  CONSTRAINT fk_tix_to   FOREIGN KEY (to_station_id)   REFERENCES stations(id),
  CONSTRAINT chk_tix_dates CHECK (valid_to >= valid_from)
) ENGINE=InnoDB;

CREATE TABLE ticket_scans (
  id            CHAR(36)    NOT NULL DEFAULT (UUID()),
  ticket_id     CHAR(36)    NOT NULL,
  inspector_id  CHAR(36)    NULL,
  result        ENUM('valid','expired','revoked','invalid') NOT NULL,
  scanned_at    DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT fk_scan_ticket    FOREIGN KEY (ticket_id)    REFERENCES season_tickets(id),
  CONSTRAINT fk_scan_inspector FOREIGN KEY (inspector_id) REFERENCES staff_users(id)
) ENGINE=InnoDB;

-- Journey check-ins: at the first station the inspector records "start", at the last one "end".
-- Per ticket and day: start first, then end (the UNIQUE key also stops two inspectors recording the same one).
CREATE TABLE ticket_journeys (
  id            CHAR(36)    NOT NULL DEFAULT (UUID()),
  ticket_id     CHAR(36)    NOT NULL,
  journey_date  DATE        NOT NULL,
  trip_no       TINYINT     NOT NULL DEFAULT 1,
  kind          ENUM('start','end') NOT NULL,
  station_id    CHAR(36)    NULL,               -- the inspector's station when it was recorded
  inspector_id  CHAR(36)    NULL,
  created_at    DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_journey_trip (ticket_id, journey_date, trip_no, kind),
  CONSTRAINT fk_journey_ticket    FOREIGN KEY (ticket_id)    REFERENCES season_tickets(id),
  CONSTRAINT fk_journey_inspector FOREIGN KEY (inspector_id) REFERENCES staff_users(id)
) ENGINE=InnoDB;

-- ========== AUDIT ==========
CREATE TABLE audit_logs (
  id              BIGINT       NOT NULL AUTO_INCREMENT,
  actor_user_id   CHAR(36)     NULL,
  actor_staff_id  CHAR(36)     NULL,
  action          VARCHAR(100) NOT NULL,
  entity          VARCHAR(100) NOT NULL,
  entity_id       CHAR(36)     NULL,
  details         JSON         NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_audit_entity (entity, entity_id),
  CONSTRAINT fk_audit_user  FOREIGN KEY (actor_user_id)  REFERENCES users(id),
  CONSTRAINT fk_audit_staff FOREIGN KEY (actor_staff_id) REFERENCES staff_users(id)
) ENGINE=InnoDB;

SET FOREIGN_KEY_CHECKS = 1;

-- ========== ADDED FOR THE BACKEND: OTP LOGIN ==========
CREATE TABLE IF NOT EXISTS otp_codes (
  id          CHAR(36)     NOT NULL,
  phone       VARCHAR(15)  NOT NULL,
  code_hash   VARCHAR(255) NOT NULL,
  expires_at  DATETIME     NOT NULL,
  attempts    TINYINT      NOT NULL DEFAULT 0,
  consumed_at DATETIME     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_otp_phone (phone, created_at)
) ENGINE=InnoDB;

-- ========== ADDED FOR THE BACKEND: E-MAIL VERIFICATION ==========
CREATE TABLE IF NOT EXISTS email_verifications (
  id          CHAR(36)     NOT NULL,
  email       VARCHAR(255) NOT NULL,
  phone       VARCHAR(15)  NOT NULL,   -- the verified phone of the person registering
  code_hash   VARCHAR(255) NOT NULL,   -- the 6-digit code is never stored
  expires_at  DATETIME     NOT NULL,
  attempts    TINYINT      NOT NULL DEFAULT 0,
  consumed_at DATETIME     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_email_ver (email, phone, created_at)
) ENGINE=InnoDB;

-- ========== PASSWORD RESET (e-mailed one-time codes, passengers and staff) ==========
CREATE TABLE IF NOT EXISTS password_resets (
  id          CHAR(36)     NOT NULL,
  audience    VARCHAR(10)  NOT NULL,              -- 'user' (passenger) or 'staff'
  account_id  CHAR(36)     NOT NULL,
  code_hash   VARCHAR(255) NOT NULL,
  expires_at  DATETIME     NOT NULL,
  attempts    TINYINT      NOT NULL DEFAULT 0,
  consumed_at DATETIME     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_pwreset_account (audience, account_id, created_at)
) ENGINE=InnoDB;

-- ========== IN-APP NOTIFICATIONS (passengers) ==========
CREATE TABLE IF NOT EXISTS notifications (
  id          CHAR(36)     NOT NULL,
  user_id     CHAR(36)     NOT NULL,
  title       VARCHAR(255) NOT NULL,
  body        TEXT         NOT NULL,
  read_at     DATETIME     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_notif_user (user_id, created_at)
) ENGINE=InnoDB;

-- ========== TRAIN TIMES (imported from a CSV; one row = one train from one station to another) ==========
CREATE TABLE IF NOT EXISTS train_times (
  id              CHAR(36)     NOT NULL,
  train_no        VARCHAR(30)  NOT NULL,
  train_name      VARCHAR(150) NULL,
  train_type      VARCHAR(40)  NULL,
  from_station_id CHAR(36)     NOT NULL,
  to_station_id   CHAR(36)     NOT NULL,
  departs         CHAR(5)      NOT NULL,   -- HH:MM, 24 hour, Sri Lanka time
  arrives         CHAR(5)      NOT NULL,   -- may be earlier than departs when the train crosses midnight
  days            CHAR(7)      NOT NULL DEFAULT '1111111',  -- Mon..Sun, 1 = runs
  source          VARCHAR(40)  NOT NULL DEFAULT 'official', -- 'sample' for invented demo data
  PRIMARY KEY (id),
  UNIQUE KEY uq_train_times (train_no, from_station_id, to_station_id),
  KEY idx_train_times_route (from_station_id, to_station_id, departs)
) ENGINE=InnoDB;

-- ========== ANNOUNCEMENTS (written by admins, shown on the passenger app's home screen) ==========
CREATE TABLE IF NOT EXISTS announcements (
  id          CHAR(36)     NOT NULL,
  title       VARCHAR(150) NOT NULL,
  body        TEXT         NOT NULL,
  pinned      TINYINT(1)   NOT NULL DEFAULT 0,
  starts_on   DATE         NOT NULL,
  ends_on     DATE         NULL,          -- NULL = until removed
  created_by  CHAR(36)     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_announcements_window (starts_on, ends_on)
) ENGINE=InnoDB;

-- ========== PROFILE PHOTO CHANGE REQUESTS (an admin approves a new photo before it replaces the old one) ==========
CREATE TABLE IF NOT EXISTS photo_changes (
  id          CHAR(36)     NOT NULL,
  user_id     CHAR(36)     NOT NULL,
  file_url    VARCHAR(255) NOT NULL,
  status      VARCHAR(20)  NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
  reason      VARCHAR(500) NULL,
  decided_by  CHAR(36)     NULL,
  decided_at  DATETIME     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_photo_changes_status (status, created_at),
  KEY idx_photo_changes_user (user_id, status)
) ENGINE=InnoDB;

-- ========== PUSH NOTIFICATION DEVICES (Firebase Cloud Messaging tokens, one row per installed app) ==========
CREATE TABLE IF NOT EXISTS device_tokens (
  id           CHAR(36)     NOT NULL,
  user_id      CHAR(36)     NOT NULL,
  token        VARCHAR(300) NOT NULL,
  platform     VARCHAR(20)  NOT NULL DEFAULT 'android',
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_device_tokens_token (token),
  KEY idx_device_tokens_user (user_id)
) ENGINE=InnoDB;
