-- A grant belongs to the GitHub ID that issued it. The primary owner has no grant row.
CREATE TABLE IF NOT EXISTS studio_co_owners (
  memberId TEXT NOT NULL PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  ownerId TEXT NOT NULL CHECK (ownerId <> memberId)
);

-- Granting ownership must also invalidate every previous web session and OAuth
-- grant, including when the first co-owner is granted directly in D1.
CREATE TRIGGER IF NOT EXISTS studio_co_owner_grant
AFTER INSERT ON studio_co_owners
BEGIN
  UPDATE members SET role='owner', epoch=lower(hex(randomblob(16))) WHERE id=NEW.memberId;
  DELETE FROM sessions WHERE memberId=NEW.memberId;
  INSERT INTO activity(actor, action, subject, link, at)
    SELECT actor.login, 'changed access for', target.login || ' to owner', '#/team',
           strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM members actor, members target WHERE actor.id=NEW.ownerId AND target.id=NEW.memberId;
END;

CREATE TRIGGER IF NOT EXISTS studio_co_owner_demote
AFTER UPDATE OF role ON members WHEN OLD.role='owner' AND NEW.role<>'owner'
BEGIN
  DELETE FROM studio_co_owners WHERE memberId=NEW.id;
  DELETE FROM sessions WHERE memberId=NEW.id;
  UPDATE members SET epoch=lower(hex(randomblob(16))) WHERE id=NEW.id;
END;
