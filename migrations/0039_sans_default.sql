-- Text is now sans-serif by default. Workspaces still on the untouched old default move with it;
-- any with a changed style keep it, and Settings can switch any workspace back to serif.
UPDATE workspaces SET style_json = '{"font":"sans","margin":"medium","banner":"none","background":"default"}'
WHERE style_json = '{"font":"serif","margin":"medium","banner":"none","background":"default"}';
