.PHONY : all clean fclean re debug debug-print ObjectStorage env env-force network up down down-v
NO_DIR = --no-print-directory
MAKE := $(MAKE) $(NO_DIR)
# MAKE := $(MAKE) -j $(NO_DIR)
NAME = ObjectStorage

COMPOSE_FILE = ./compose.yml
ENV_FILE_SCRIPT = ./setup_env.sh
PROJECT := objectstorage
COMPOSE := docker compose -f $(COMPOSE_FILE) -p $(PROJECT)
BUILT_IMAGES := object-api:local

# Colors for status lines (bold cyan / reset)
INFO  = \033[1;36m
RESET = \033[0m

all:
	@$(MAKE) $(NAME)

$(NAME): network env
	@$(MAKE) up

build: env
	@printf '$(INFO)==> Building images$(RESET)\n'
	@$(COMPOSE) build

network:
	@printf '$(INFO)==> Generating networks $(RESET)\n'
	@docker network inspect api-network >/dev/null 2>&1 || docker network create --internal api-network
	@docker network inspect monitoring-network >/dev/null 2>&1 || docker network create --internal monitoring-network

env:
	@printf '$(INFO)==> Generating .env with $(ENV_FILE_SCRIPT)$(RESET)\n'
	@chmod +x $(ENV_FILE_SCRIPT)
	@$(ENV_FILE_SCRIPT) --non-interactive

env-force:
	@printf '$(INFO)==> Generating .env with $(ENV_FILE_SCRIPT) --force$(RESET)\n'
	@chmod +x $(ENV_FILE_SCRIPT)
	@$(ENV_FILE_SCRIPT) --non-interactive --force

up: network env
	@printf '$(INFO)==> Starting services$(RESET)\n'
	@$(COMPOSE) up -d

down:
	@printf '$(INFO)==> Stopping containers$(RESET)\n'
	@$(COMPOSE) down --remove-orphans

down-v:
	@printf '$(INFO)==> Stopping containers and removing volumes$(RESET)\n'
	@$(COMPOSE) down -v --remove-orphans

list:
	@docker ps --filter label=com.docker.compose.project=$(PROJECT)

VOLUMES_SCRIPT := ./volumes.sh

save:
	@bash $(VOLUMES_SCRIPT) save

backup:
	@bash $(VOLUMES_SCRIPT) restore

open:
	@bash $(VOLUMES_SCRIPT) open

volumes-list:
	@bash $(VOLUMES_SCRIPT) list

volumes-help:
	bash $(VOLUMES_SCRIPT) --help

status:
	docker ps

status-all:
	docker ps -a

stop:
	@$(COMPOSE) stop

stop-all:
	docker stop $(shell docker ps -q)

clean: down
	@printf '$(INFO)==> Removing image $(IMAGE)$(RESET)\n'
	@docker rmi $(IMAGE) 2>/dev/null || true

clean-all: down-v
	@printf '$(INFO)==> Removing image $(IMAGE)$(RESET)\n'
	@docker rmi $(IMAGE) 2>/dev/null || true

clean-all-volumes:
	@docker volume ls -q --filter label=com.docker.compose.project=$(PROJECT) | xargs -r docker volume rm || true

reset:
	@$(MAKE) stop-all || true
	@$(MAKE) clean-all  || true
	@$(MAKE) clean-all-volumes || true
	@$(MAKE) rm-volumes

fclean:
	@$(MAKE) clean-all

re:
	@$(MAKE) fclean
	@$(MAKE) all

debug-print:
	@ls -Al -R --color=auto --ignore=.git
