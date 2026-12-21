local api = vim.api
local icons = require('nvim-web-devicons')
local ns = api.nvim_create_namespace('dir_icons')

api.nvim_create_autocmd('User', {
  group = api.nvim_create_augroup('DirIcons', { clear = true }),
  pattern = 'DirReadPost',
  callback = function(ev)
    local buf = ev.buf
    api.nvim_buf_clear_namespace(buf, ns, 0, -1)
    for i, name in ipairs(api.nvim_buf_get_lines(buf, 0, -1, false)) do
      if name ~= '' then
        local icon, hl
        if name:sub(-1) == '/' then
          icon, hl = '', 'Directory'
        else
          icon, hl = icons.get_icon(name, nil, { default = true })
        end
        api.nvim_buf_set_extmark(buf, ns, i - 1, 0, {
          virt_text = { { icon .. ' ', hl } },
          virt_text_pos = 'inline',
        })
      end
    end
  end,
})
