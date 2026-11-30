-- The refund transaction (state 'refunded'): anyone may send Bull's refund(id) after the agreement
-- expires; the server checks the receipt shows the USDG going back to the requester.
ALTER TABLE tasks ADD COLUMN refund_tx TEXT;
