-- The hourly message about shop prices that follow a rule goes (backend decision 083): the shop price rules and their follow pass are
-- gone, so nothing sends the staff event `retail.prices_followed` any more and the code no longer registers it. Its two default templates
-- (email and Telegram, migration 0044) are deleted, so the console's template list shows no template of an event that does not exist.
-- The notifications sent before stay as history.
DELETE FROM "notification_templates" WHERE "event" = 'retail.prices_followed';
