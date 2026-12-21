FROM mcr.microsoft.com/devcontainers/base:bookworm

# Node is needed because the extension tests execute TypeScript directly;
# Node 24+ strips types natively, so there is no build step. Test packages are
# installed project-locally from package-lock.json, never globally in the image.
RUN curl -fsSL https://deb.nodesource.com/setup_lts.x | bash - \
    && apt-get install -y nodejs

# General development tools. Agent sessions and credentials stay on the host.
# unzip unpacks downloaded tool archives.
RUN apt-get update && export DEBIAN_FRONTEND=noninteractive \
    && apt-get install -y tmux git curl jq unzip \
    && rm -rf /var/lib/apt/lists/*

# Give non-interactive shells a no-op git editor. Nothing here sets core.editor,
# so git falls back to vi, and vi blocks forever when stdin is not a terminal.
# BASH_ENV is read by non-interactive bash only, so an interactive shell keeps
# its real editor.
RUN printf 'export GIT_EDITOR=true\n' > /etc/devcontainer-bash-env
ENV BASH_ENV=/etc/devcontainer-bash-env

# gh remains available as a general-purpose CLI for public repositories and
# explicitly authenticated use. The image configures no token, credential
# helper, or agent state; host GitHub authentication is not forwarded here.
RUN curl -fsSL -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
      https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    && test -s /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && export DEBIAN_FRONTEND=noninteractive \
    && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/* \
    && gh --version

# Powerlevel10k (standalone; no Oh My Zsh required)
RUN git clone --depth=1 https://github.com/romkatv/powerlevel10k.git /home/vscode/powerlevel10k \
    && chown -R vscode:vscode /home/vscode/powerlevel10k

WORKDIR /workspace

COPY .devcontainer/shell/aliases.zsh /home/vscode/.aliases.zsh
COPY .devcontainer/shell/p10k.zsh /home/vscode/.p10k.zsh
COPY .devcontainer/shell/tmux.conf /home/vscode/.tmux.conf
COPY .devcontainer/shell/osc52-clipboard /usr/local/bin/osc52-clipboard
COPY .devcontainer/entrypoint.sh /usr/local/bin/ahe-devcontainer-entrypoint

# Keep shell, tmux, clipboard, and git conveniences in the image so no
# lifecycle hook is needed. OSC 52 lets clipboard clients reach the outer
# terminal when no local display socket exists.
RUN touch /home/vscode/.zshrc \
    && printf '%s\n' \
      'source /home/vscode/.aliases.zsh' \
      'source /home/vscode/powerlevel10k/powerlevel10k.zsh-theme' \
      '[[ -f ~/.p10k.zsh ]] && source ~/.p10k.zsh' \
      >> /home/vscode/.zshrc \
    && chmod 0755 /usr/local/bin/osc52-clipboard /usr/local/bin/ahe-devcontainer-entrypoint \
    && ln -sf /usr/local/bin/osc52-clipboard /usr/local/bin/wl-copy \
    && ln -sf /usr/local/bin/osc52-clipboard /usr/local/bin/xclip \
    && ln -sf /usr/local/bin/osc52-clipboard /usr/local/bin/xsel \
    && git config --system alias.st status \
    && git config --system alias.co checkout \
    && git config --system alias.br branch \
    && git config --system alias.last 'log -1 HEAD --stat' \
    && git config --system alias.lg 'log --oneline --decorate --graph -20' \
    && chown vscode:vscode /home/vscode/.aliases.zsh /home/vscode/.p10k.zsh /home/vscode/.tmux.conf /home/vscode/.zshrc
